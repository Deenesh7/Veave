/**
 * Saving what was read. The agent reads the pages that answer the plan's open subtopics and often records nothing from them (live IISc
 * runs: ten pages re-read in a gap round, two facts saved). This module finds, on pages already read, the sentences and table rows that
 * answer an open subtopic, judged by exactly the rules completeness uses (the subtopic's own words AND the needed kind of value):
 *  - suggestions(): shown to the agent in the result of every page read, ready to copy into save_finding;
 *  - harvest(): finds the best few candidates per open subtopic by these rules, asks the model ONE yes/no question per candidate (does
 *    this statement, on its own, answer this subtopic?) and saves the best confirmed one through the same FindingsBook verification (the
 *    quote must be on the page, its figures too, the place check), copied word for word and marked origin "harvest". The model only
 *    picks among exact quotes; nothing is paraphrased or inferred. Without a model to confirm, nothing is harvested: word overlap alone
 *    picked wrong statements in live runs ("two years of full-time employment ..." as the founding date).
 * Only official / government / academic pages are harvested. No page is opened and no search is made here: it costs no budget.
 */
const completeness = require('./completeness');

const CURRENT_YEAR = new Date().getFullYear();
const MIN_WORDS = 6;

/** The sentences of a page's text: each line split at sentence ends; headings, menu lines and fragments dropped. */
function sentencesOf(page) {
  const out = [];
  // The words of the page's own links: a line made only of them is a row of links ("Eligibility criteria Important dates Campus life").
  const linkWords = new Set((page?.links || []).flatMap((link) => String(link.text || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []));
  for (const raw of String(page?.text || '').split('\n')) {
    const line = raw.replace(/^\s*(?:#+|[-*•]|\d+[.)])\s*/, '').trim();
    if (!line || line.length < 30) continue;
    for (const part of line.split(/(?<=[.!?])\s+(?=[A-Z0-9("'])/)) {
      const sentence = part.trim();
      const words = sentence.split(/\s+/);
      if (words.length < MIN_WORDS || sentence.length > 360) continue;
      // A run of capitalised link labels ("Home About Us Research Highlights Academics") is a menu, not a sentence.
      const capitals = words.filter((word) => /^[A-Z]/.test(word)).length;
      // A statement is a whole sentence: headings ("Cut-off Report used for shortlisting ... 2026-27:") and fragments are not.
      if (!/[.!?]["')\]]?$/.test(sentence) || capitals / words.length > 0.5) continue;
      // ... that starts like one: not mid-sentence ("two years of ...") nor an enumerated clause ("(b) B.E./B.Tech. ...").
      if (!/^[A-Z0-9"“‘']/.test(sentence) || /^(?:note|nb|n\.b)\b/i.test(sentence)) continue;
      // A pointer elsewhere is not an answer ("For eligibility ... Please click here.").
      if (/\b(?:click here|please click|read more|know more|see more|for (?:more )?details|visit (?:the|our) (?:page|website|link))\b/i.test(sentence)) continue;
      const tokens = sentence.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
      if (linkWords.size && tokens.every((token) => linkWords.has(token))) continue;
      out.push(sentence);
    }
  }
  return [...new Set(out)];
}

/**
 * A table's rows as statements: "Event: Last date to apply; Date: 6 March 2026", quoted as the row's own cells. Only a real data table
 * (a header of labels, one per column, every cell holding something): a layout table of names and offices (live IISc: "Prof. Rahul Roy:
 * Prof. Kaushal Verma; Dept. of ...") or of address fragments ("Mailing Address: Telephone; :;") is no statement.
 */
function tableRowsOf(page) {
  const out = [];
  const real = /[\p{L}\p{N}]/u;
  for (const table of page?.tables || []) {
    const header = (table.header || []).map((cell) => String(cell || '').trim());
    if (header.length < 2 || header.some((cell) => !/\p{L}{3,}/u.test(cell) || cell.length > 40)) continue;
    // A header row that is itself a row of names / data (titles, two capitalised names) is no header.
    if (header.some((cell) => /^(?:prof|dr|mr|mrs|ms|shri|smt)\b\.?/i.test(cell))) continue;
    for (const row of (table.rows || []).slice(0, 40)) {
      const cells = row.map((cell) => String(cell || '').replace(/\s+/g, ' ').trim());
      if (cells.length !== header.length || cells.some((cell) => !real.test(cell)) || cells.join(' ').length < 12) continue;
      const claim = cells.map((cell, index) => (header[index] && header[index].toLowerCase() !== cell.toLowerCase() ? `${header[index]}: ${cell}` : cell)).join('; ');
      out.push({ claim: claim.slice(0, 300), quote: cells.join(' ').slice(0, 300) });
    }
  }
  return out;
}

/** A date sentence about a cycle long gone ("Applications for 2014 ...") answers no CURRENT date. */
function stale(kind, text) {
  if (kind !== 'date') return false;
  const years = (String(text).match(/\b(?:19|20)\d\d\b/g) || []).map(Number);
  return years.length > 0 && Math.max(...years) < CURRENT_YEAR - 1 && !/\b(?:founded|established|since|in \d{4}, )/i.test(text);
}

/**
 * The statements of one page that answer one subtopic, best first: { claim, quote, fit }. Judged with completeness.judgeSubtopic on the
 * statement alone, filed under the category (as the agent would file it).
 */
// What a statement must show, by kind, before it is saved WITHOUT the agent choosing it (stricter than the completeness judge, which also
// sees facts the agent chose): a date is a real day or month, not a bare year ("GATE 2026 results may not be available" is no date).
const MONTH = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i;
const FULL_DATE = (text) => (MONTH.test(text) && /\b\d{1,2}(?:st|nd|rd|th)?\b/.test(text)) || /\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/.test(text);
const HARVESTED_KINDS = new Set(['text', 'date', 'number', 'contact', 'person_current', 'person']); // never lists: what belongs in one is a judgement
const TABLE_KINDS = new Set(['date', 'number', 'contact']);
// A word of the text shares the label word's start: "eligible" ~ "eligibili(ty)", "selected" ~ "selecti(on)"; "process" is not "procedu(re)".
const sharesStart = (text, stemmed) => (text.toLowerCase().match(/\p{L}+/gu) || []).some((token) => {
  let common = 0;
  while (common < token.length && common < stemmed.length && token[common] === stemmed[common]) common += 1;
  return common >= Math.max(5, Math.min(stemmed.length, token.length) - 2);
});

/** The label words only this subtopic has among its siblings (as the completeness judge computes them). */
function ownLabelWords(category, subtopic, nameWords) {
  const stems = completeness.subtopicStems(subtopic, category, { nameWords });
  const siblings = (category.subtopics || []).filter((other) => other.id !== subtopic.id).flatMap((other) => [...completeness.subtopicStems(other, category, { nameWords })]);
  const own = stems.label.filter((word) => !siblings.some((other) => other.startsWith(word) || word.startsWith(other)));
  return own.length ? own : stems.label;
}

function answersOn(page, category, subtopic, { nameWords = [], listItemsOf = null } = {}) {
  if (!HARVESTED_KINDS.has(subtopic.kind)) return [];
  const statements = [...sentencesOf(page).map((sentence) => ({ claim: sentence, quote: sentence })), ...(TABLE_KINDS.has(subtopic.kind) ? tableRowsOf(page) : [])];
  const labelWords = ownLabelWords(category, subtopic, nameWords);
  const found = [];
  for (const statement of statements) {
    if (stale(subtopic.kind, statement.claim)) continue;
    if (subtopic.kind === 'date' && !FULL_DATE(statement.claim)) continue;
    // A sentence about the subtopic names it: a word of its own label ("eligibility", "selection"), not only a term it shares.
    if (subtopic.kind === 'text' && labelWords.length && !labelWords.some((word) => sharesStart(statement.claim, word))) continue;
    const probe = { id: 'probe', section: category.id, claim: statement.claim, status: 'verified' };
    const verdict = completeness.judgeSubtopic(subtopic, category, [probe], { nameWords });
    if (verdict.state !== 'answered') continue;
    found.push({ ...statement, fit: verdict.fits?.probe || 0 });
  }
  // The best fit first; on a tie the shorter statement (less that is not about the subtopic).
  return found.sort((a, b) => b.fit - a.fit || a.claim.length - b.claim.length);
}

/** The open subtopics of the plan's required categories, from a completeness evaluation: [{ category, subtopic }]. */
function openSubtopics(plan, evaluation) {
  const out = [];
  for (const row of evaluation?.categories || []) {
    if (row.priority !== 'required' || row.resolved || ['covered', 'declared_missing'].includes(row.state)) continue;
    const category = plan.categories.find((item) => item.id === row.id);
    for (const verdict of row.subtopics || []) {
      if (verdict.state !== 'open') continue;
      const subtopic = (category?.subtopics || []).find((item) => item.id === verdict.id);
      if (subtopic) out.push({ category, subtopic });
    }
  }
  return out;
}

/**
 * For the result of a page read: the statements on THIS page that answer still-open required subtopics (one per subtopic, at most `limit`).
 * @returns [{ subtopic: "Admissions › Eligibility", section, claim, evidence_quote }]
 */
function suggestions(page, { plan, evaluation, nameWords = [], listItemsOf = null, limit = 4 } = {}) {
  if (!page || !plan?.categories?.length) return [];
  const out = [];
  for (const { category, subtopic } of openSubtopics(plan, evaluation)) {
    const best = answersOn(page, category, subtopic, { nameWords, listItemsOf })[0];
    if (best) out.push({ subtopic: `${category.label} › ${subtopic.label}`, section: category.label, claim: best.claim, evidence_quote: best.quote });
    if (out.length >= limit) break;
  }
  return out;
}

const KIND_HINT = { date: 'needs a real date or period', number: 'needs the figure', contact: 'needs the address, phone or email itself', person_current: 'needs the person who holds it NOW', person: 'needs the person', text: 'needs the information itself' };

/**
 * A confirm function for harvest() built on a model call: one question for all candidates, JSON answer. Errors and unreadable answers
 * confirm nothing.
 */
function confirmWith(ask, organisation = '') {
  if (typeof ask !== 'function') return null;
  return async (items) => {
    const system = `You check whether quoted statements from ${organisation ? `the web pages of ${organisation}` : "an organisation's own web pages"} answer specific questions. For each numbered item, say whether the statement, read on its own, DIRECTLY gives the information asked for (a date for a date, the phone number for a phone, the requirement itself for eligibility, the person who holds a role now for a current role). It does NOT answer when it is a heading, a fragment, a note or condition about something else, a pointer to another page, an old or unrelated cycle, or only mentions the topic. When unsure, say no. Reply with JSON only: {"answers": [the numbers of the items that answer]}`;
    const user = items.map((item) => `${item.n}. Question: ${item.category} - ${item.subtopic} (${KIND_HINT[item.kind] || KIND_HINT.text})\n   Statement: "${item.claim}"`).join('\n');
    const text = String(await ask(system, user) || '');
    const json = /\{[\s\S]*\}/.exec(text)?.[0];
    const answers = json ? JSON.parse(json).answers : [];
    return new Set((Array.isArray(answers) ? answers : []).map(Number).filter(Number.isFinite));
  };
}

/**
 * Saves, for every open required subtopic, the best CONFIRMED statement found on the official pages already read, through book.add (the
 * same verification as save_finding). Up to `perSubtopic` candidates per subtopic are put to `confirm` (async (items) => Set of item
 * numbers that answer), all in one call; one statement is saved per subtopic; a statement is never saved twice.
 * @returns {{ saved: [{ id, category, subtopic, url, claim }], refused, candidates, confirmed }}
 */
async function harvest({ plan, book, session, evaluation, isOfficial = () => true, nameWords = [], listItemsOf = null, limit = 12, perSubtopic = 3, confirm = null } = {}) {
  const saved = [];
  let refused = 0;
  if (!plan?.categories?.length || typeof confirm !== 'function') return { saved, refused, candidates: 0, confirmed: 0 };
  const pages = [...session.pages.values()].filter((page) => page && !page.error && isOfficial(page.finalUrl || page.url));
  const used = new Set(book.items.map((item) => String(item.quote || '').toLowerCase()));
  const items = [];
  for (const { category, subtopic } of openSubtopics(plan, evaluation).slice(0, limit)) {
    const all = pages.flatMap((page) => answersOn(page, category, subtopic, { nameWords, listItemsOf }).map((item) => ({ ...item, page })));
    const seen = new Set();
    const top = all.sort((a, b) => b.fit - a.fit || a.claim.length - b.claim.length).filter((item) => {
      const key = item.quote.toLowerCase();
      if (used.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, perSubtopic);
    for (const item of top) items.push({ ...item, n: items.length + 1, category: category.label, subtopic: subtopic.label, kind: subtopic.kind });
  }
  if (!items.length) return { saved, refused, candidates: 0, confirmed: 0 };
  let yes = new Set();
  try { yes = await confirm(items.map(({ n, category, subtopic, kind, claim }) => ({ n, category, subtopic, kind, claim }))); } catch (error) {
    if (/abort|cancel/i.test(error?.message || '')) throw error;
    yes = new Set();
  }
  const done = new Set();
  for (const item of items) {
    if (!yes.has(item.n) || done.has(`${item.category}|${item.subtopic}`) || used.has(item.quote.toLowerCase())) continue;
    const url = item.page.finalUrl || item.page.url;
    const result = book.add({ section: item.category, claim: item.claim, sourceUrl: url, quote: item.quote, subtopic: item.subtopic });
    used.add(item.quote.toLowerCase());
    if (result.ok && result.status === 'verified' && !result.duplicate) {
      const entry = book.items.find((fact) => fact.id === result.id);
      if (entry) entry.origin = 'harvest';
      done.add(`${item.category}|${item.subtopic}`);
      saved.push({ id: result.id, category: item.category, subtopic: item.subtopic, url, claim: item.claim });
    } else if (!result.duplicate) {
      // A statement the verification refuses is not kept as an "unverified finding" of the agent's: it was only tried.
      refused += 1;
      const index = book.items.findIndex((entry) => entry.id === result.id);
      if (index === book.items.length - 1) book.items.pop();
    }
  }
  return { saved, refused, candidates: items.length, confirmed: [...yes].filter((n) => items.some((item) => item.n === n)).length };
}

module.exports = { harvest, confirmWith, suggestions, answersOn, sentencesOf, tableRowsOf, openSubtopics, FULL_DATE };
