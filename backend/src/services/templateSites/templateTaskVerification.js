/**
 * Does the finished page do what was asked? Judged stage by stage, never from "the model returned code":
 *
 *   found a picture  !=  chose it  !=  downloaded it  !=  stored it  !=  put it in the code  !=  the browser shows it
 *
 * Each of those is a stage of its own in the ledger. When a required stage fails, only that operation is retried (the people whose
 * portraits are missing, not the page), work that succeeded is kept, and the retries are limited. What is left is reported exactly:
 * which stage, how many were expected, how many there are, why, how often it was tried and what the owner can do.
 */
const path = require('node:path').posix;
const { associatePortraits } = require('./templatePersonPortraits');

const STATES = Object.freeze({ COMPLETED: 'COMPLETED', PARTIALLY_COMPLETED: 'PARTIALLY_COMPLETED', FAILED: 'FAILED', NEEDS_USER_INPUT: 'NEEDS_USER_INPUT' });
const RETRIES = () => (Number(process.env.TEMPLATE_RECOVERY_RETRIES) > 0 ? Math.min(Number(process.env.TEMPLATE_RECOVERY_RETRIES), 5) : 2);

const STOCK = /unsplash\.com|pravatar|randomuser|picsum|placeholder|placehold|dummyimage|lorem|gravatar/i;
const RECORD = /\{[^{}]*\}/g;
const KEY = (names) => new RegExp(`(\\b(?:${names})\\s*:\\s*)(["'\`])([^"'\`]*)\\2`);
const NAME = KEY('name');
const ROLE = KEY('role|designation|position|title|post');
const IMAGE = KEY('image|img|photo|picture|portrait|avatar|headshot');
const IMPORT = /from\s+(["'])(\.{1,2}\/[^"']+)\1/g;

const withoutExt = (file) => file.replace(/\.(?:jsx?|tsx?)$/, '');

/** The page's own file and the data files (src/data) it imports: where a list of people can be written. */
function sourceFilesOf(files, page) {
  const own = files.find((file) => file.path === page.componentPath);
  if (!own || typeof own.content !== 'string') return [];
  const out = [own];
  for (const match of own.content.matchAll(IMPORT)) {
    const base = withoutExt(path.normalize(path.join(path.dirname(own.path), match[2])));
    const found = files.find((file) => withoutExt(file.path) === base && /^src\/data\//.test(file.path) && typeof file.content === 'string');
    if (found && !out.includes(found)) out.push(found);
  }
  return out;
}

/**
 * The people a page shows WITH a place for a picture: records that have a name, a role and a picture field.
 * [{ file, name, role, image }] - a name without a picture field has no portrait to verify, and is not counted.
 */
function peopleOnPage(files, page) {
  const people = [];
  for (const file of sourceFilesOf(files, page)) {
    for (const match of file.content.matchAll(RECORD)) {
      const name = NAME.exec(match[0]); const role = ROLE.exec(match[0]); const image = IMAGE.exec(match[0]);
      if (name && role && image && name[3].trim().length > 2) people.push({ file: file.path, name: name[3].trim(), role: role[3].trim(), image: image[3].trim() });
    }
  }
  return people;
}

/** One check per person. `known` = picture files that exist (from the site) so a path in the code is proved to lead somewhere. */
function verifyPortraits(files, people, { known = new Set() } = {}) {
  const have = new Set([...files.map((file) => file.path), ...known]);
  const use = new Map();
  people.forEach((person) => { if (person.image) use.set(person.image, (use.get(person.image) || 0) + 1); });
  const results = people.map((person) => {
    const value = person.image;
    let problem = null;
    if (!value) problem = 'no picture is set';
    else if (STOCK.test(value)) problem = 'a stock or placeholder picture stands in for the portrait';
    else if (use.get(value) > 1) problem = `the same picture is used for ${use.get(value)} people`;
    else if (!/^https?:\/\//i.test(value) && !have.has(`public${value.startsWith('/') ? '' : '/'}${value}`) && !have.has(value.replace(/^\//, ''))) problem = 'the picture file is not in the website';
    return { name: person.name, role: person.role, image: value || null, ok: !problem, problem };
  });
  return { expected: people.length, actual: results.filter((item) => item.ok).length, results };
}

/** Sets the picture field of each named record. Returns { files, placed: [names], missing: [names] }. */
function placePortraits(files, page, portraits) {
  const placed = [];
  const next = files.map((file) => {
    if (typeof file.content !== 'string' || !sourceFilesOf(files, page).some((source) => source.path === file.path)) return file;
    const content = file.content.replace(RECORD, (record) => {
      const name = NAME.exec(record);
      const wanted = name && portraits.get(name[3].trim());
      if (!wanted || !IMAGE.test(record)) return record;
      placed.push(name[3].trim());
      return record.replace(IMAGE, (whole, key, quote) => `${key}${quote}${wanted}${quote}`);
    });
    return content === file.content ? file : { ...file, content };
  });
  return { files: next, placed, missing: [...portraits.keys()].filter((name) => !placed.includes(name)) };
}

/** Pages one step from a source page that probably list the same people (same website; team, leadership, about, faculty ...). */
function relatedPages(html, baseUrl, { limit = 3 } = {}) {
  const found = [];
  let host = '';
  try { host = new URL(baseUrl).hostname; } catch { return found; }
  for (const match of String(html).matchAll(/<a\b[^>]*\bhref=["']([^"'#]+)["']/gi)) {
    try {
      const url = new URL(match[1].replace(/&amp;/g, '&'), baseUrl);
      if (url.hostname === host && url.href !== baseUrl && /(team|leader|about|faculty|management|people|staff|board|governance|administration|officers)/i.test(url.pathname) && !found.includes(url.href)) found.push(url.href);
    } catch { /* not an address */ }
  }
  return found.slice(0, limit);
}

/**
 * Finds the portraits of `people` (the ones still missing) on the source pages, downloads and stores them. Only the operations that
 * fail are repeated: a person already stored is never fetched again. Attempt 1 reads the pages the owner named; later attempts read the
 * pages those link to that look like a people page.
 *
 * deps: { fetchPage(url) -> { html, finalUrl }, fetchPicture(url) -> { buffer, name }, upload({ buffer, name }) -> { path } }
 */
async function recoverPortraits({ people, sources, deps, retries = RETRIES(), onEvent = () => {} }) {
  const wanted = people.map((person) => ({ name: person.name, role: person.role }));
  const stored = new Map();       // person -> path (kept across attempts)
  const failures = new Map();     // person -> { stage, reason }
  const evidence = new Map();     // person -> association evidence
  const seenPages = new Set();
  let queue = [...sources];
  let attempts = 0;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const remaining = wanted.filter((person) => !stored.has(person.name));
    if (!remaining.length || !queue.length) break;
    attempts = attempt;
    onEvent('portrait_candidates', 'started', { attempt, pages: queue.length, remaining: remaining.length });
    const nextQueue = [];
    for (const address of queue) {
      if (seenPages.has(address)) continue;
      seenPages.add(address);
      let page;
      try { page = await deps.fetchPage(address); } catch (error) { failures.set('*page*' + address, { stage: 'portrait_candidates', reason: `the page ${address} could not be read (${String(error.message).slice(0, 120)})` }); continue; }
      nextQueue.push(...relatedPages(page.html, page.finalUrl));
      const still = remaining.filter((person) => !stored.has(person.name));
      if (!still.length) break;
      const found = associatePortraits(page.html, { baseUrl: page.finalUrl, people: still });
      onEvent('portrait_association', 'info', { page: address, ...found.summary });
      for (const item of found.associations) {
        if (item.status !== 'assigned') { if (!failures.has(item.person) || item.status !== 'missing') failures.set(item.person, { stage: 'portrait_association', reason: `${item.status}: ${(item.evidence || []).join('; ')}` }); continue; }
        let picture;
        try { picture = await deps.fetchPicture(item.imageUrl); } catch (error) { failures.set(item.person, { stage: 'portrait_download', reason: `the picture could not be downloaded (${String(error.message).slice(0, 120)})` }); continue; }
        try {
          const saved = await deps.upload({ buffer: picture.buffer, name: picture.name });
          stored.set(item.person, saved.path);
          evidence.set(item.person, { url: item.imageUrl, confidence: item.confidence, method: item.method, evidence: item.evidence });
          failures.delete(item.person);
        } catch (error) { failures.set(item.person, { stage: 'portrait_upload', reason: `the picture could not be stored (${String(error.message).slice(0, 120)})` }); }
      }
    }
    queue = nextQueue.filter((address) => !seenPages.has(address));
    onEvent('portrait_candidates', 'done', { attempt, stored: stored.size, remaining: wanted.length - stored.size });
  }
  return { stored, failures, attempts, evidence, remaining: wanted.filter((person) => !stored.has(person.name)).map((person) => person.name) };
}

/** A failure in the shape the owner's screen and the log both use. */
const failure = (stage, { expected = null, actual = null, reason, attempts = 0, recoveryAvailable = false, suggestedAction = '', needsUser = false, items = [] }) => ({ stage, status: 'failed', expected, actual, reason, attempts, recoveryAvailable, suggestedAction, needsUser, items });

/**
 * Judges the requirements from what the stages found.
 * @param {object[]} requirements
 * @param {object}   checks  { people: { count }, portraits: { expected, actual, failures: [..] } | null, sourcesOk: true|false|null }
 * @returns {{ state, requirements: object[], failures: object[], summary: string }}
 */
function evaluate(requirements, checks) {
  const judged = requirements.map((req) => {
    if (req.type === 'people') {
      const count = checks.people?.count || 0;
      return count > 0 ? { ...req, status: 'passed', actual: count } : { ...req, status: 'failed', actual: 0, failure: failure('content', { expected: req.expectedCount, actual: 0, reason: 'The page lists no people with a name and a role.', suggestedAction: 'Describe the people to list, or give the address of the page that lists them.' }) };
    }
    if (req.type === 'source') {
      if (checks.sourcesOk === null || checks.sourcesOk === undefined) return { ...req, status: 'unverified' };
      return checks.sourcesOk ? { ...req, status: 'passed' } : { ...req, status: 'failed', failure: failure('research', { reason: 'None of the research came from the page that was named.', suggestedAction: 'Check that the address opens, then try again.', recoveryAvailable: true }) };
    }
    if (req.type === 'images') {
      if (req.subtype === 'portraits') {
        const result = checks.portraits;
        if (!result) return { ...req, status: 'unverified' };
        if (result.expected === 0) return { ...req, status: 'skipped', note: 'The page shows no portrait slots.' };
        if (result.actual >= result.expected) return { ...req, status: 'passed', expected: result.expected, actual: result.actual };
        return { ...req, status: 'failed', expected: result.expected, actual: result.actual, failure: result.failure };
      }
      return { ...req, status: checks.images === false ? 'failed' : 'unverified' };
    }
    return { ...req, status: 'passed' };
  });
  const failed = judged.filter((req) => req.required && req.status === 'failed');
  const passed = judged.filter((req) => req.status === 'passed');
  let state = STATES.COMPLETED;
  if (failed.length) state = failed.some((req) => req.failure?.needsUser) ? STATES.NEEDS_USER_INPUT : (passed.length ? STATES.PARTIALLY_COMPLETED : STATES.FAILED);
  const failures = failed.map((req) => ({ requirement: req.id, description: req.description, ...req.failure }));
  return { state, requirements: judged, failures, summary: summarize(state, judged, failures) };
}

/** The owner's account, in plain words, of what was done and what was not. */
function summarize(state, judged, failures) {
  const done = judged.filter((req) => req.status === 'passed').map((req) => req.description);
  const lines = [];
  if (state === STATES.COMPLETED) { lines.push('Everything that was asked for is in place and was checked.'); }
  else {
    if (done.length) lines.push(`Done and checked: ${done.join('; ')}.`);
    failures.forEach((item) => lines.push(`Not done: ${item.description}${item.expected !== null && item.expected !== undefined ? ` (${item.actual ?? 0} of ${item.expected})` : ''}. ${item.reason}${item.suggestedAction ? ` ${item.suggestedAction}` : ''}`));
  }
  const unverified = judged.filter((req) => req.status === 'unverified').map((req) => req.description);
  if (unverified.length) lines.push(`Could not be checked: ${unverified.join('; ')}.`);
  return lines.join(' ');
}

/**
 * The whole judgement for one finished page.
 *
 * @param {object}   p
 * @param {object[]} p.requirements   from extractRequirements
 * @param {object[]} p.files          the page writer's result files
 * @param {object}   p.page           { name, componentPath }
 * @param {string[]} p.sources        pages the owner named, then the research's sources for the people
 * @param {object}   p.deps           { fetchPage, fetchPicture, upload, renderCheck?(files) -> { ok, reason }, researchSources?: string[] }
 * @param {function} p.onEvent        (stage, status, detail) progress for the owner
 * @returns {Promise<{ files, outcome, ledger }>}
 */
async function verifyAndRecover({ requirements, files, page, sources = [], deps, retries = RETRIES(), onEvent = () => {} }) {
  const ledger = [];
  const note = (stage, status, detail = {}) => { ledger.push({ stage, status, ...detail, at: new Date().toISOString() }); onEvent(stage, status, detail); };
  note('requirements', 'passed', { count: requirements.length, required: requirements.filter((req) => req.required).length });
  let current = files;
  const wantsPortraits = requirements.some((req) => req.subtype === 'portraits' && req.required);
  const people = peopleOnPage(current, page);
  const checks = { people: { count: people.length }, portraits: null, sourcesOk: null, images: deps.imagesCheck ? deps.imagesCheck() : undefined };
  note('content', people.length ? 'passed' : 'failed', { expected: null, actual: people.length });

  const explicit = requirements.find((req) => req.type === 'source')?.sources || [];
  if (explicit.length && deps.researchSources) {
    const hosts = new Set(deps.researchSources.map((address) => { try { return new URL(address).hostname.replace(/^www\./, ''); } catch { return ''; } }));
    checks.sourcesOk = explicit.some((address) => { try { return hosts.has(new URL(address).hostname.replace(/^www\./, '')); } catch { return false; } });
    note('research', checks.sourcesOk ? 'passed' : 'failed', { sources: explicit });
  }

  if (wantsPortraits) {
    let state = verifyPortraits(current, people);
    note('portrait_selected', state.actual === state.expected ? 'passed' : 'failed', { expected: state.expected, actual: state.actual });
    let attempts = 0;
    let lastFailures = new Map();
    const missing = state.results.filter((item) => !item.ok);
    if (missing.length) {
      const pagesToRead = [...new Set([...explicit, ...sources])].slice(0, 6);
      if (!pagesToRead.length) {
        note('portrait_candidates', 'failed', { expected: missing.length, actual: 0, reason: 'No page to take the portraits from was named or found.' });
      } else {
        onEvent('recovery', 'started', { people: missing.map((item) => item.name) });
        const found = await recoverPortraits({ people: people.filter((person) => missing.some((item) => item.name === person.name)), sources: pagesToRead, deps, retries, onEvent: (stage, status, detail) => onEvent(stage, status, detail) });
        attempts = found.attempts; lastFailures = found.failures;
        note('portrait_candidates', attempts ? 'passed' : 'failed', { pagesRead: pagesToRead.length, attempts });
        note('portrait_association', found.evidence.size === missing.length ? 'passed' : found.evidence.size ? 'partial' : 'failed', { expected: missing.length, actual: found.evidence.size, matches: [...found.evidence].map(([person, item]) => ({ person, confidence: item.confidence, method: item.method })) });
        note('portrait_download', found.stored.size ? 'passed' : 'failed', { expected: missing.length, actual: found.stored.size });
        note('portrait_upload', found.stored.size ? 'passed' : 'failed', { expected: missing.length, actual: found.stored.size });
        if (found.stored.size) {
          const placed = placePortraits(current, page, found.stored);
          const known = new Set([...found.stored.values()].map((value) => `public${value}`));
          let candidate = placed.files;
          let renderOk = true; let renderReason = '';
          if (deps.renderCheck) {
            try { const rendered = await deps.renderCheck(candidate); renderOk = rendered?.ok !== false; renderReason = rendered?.reason || ''; } catch (error) { renderOk = false; renderReason = String(error.message).slice(0, 160); }
          }
          if (renderOk) { current = candidate; note('portrait_insert', placed.missing.length ? 'partial' : 'passed', { expected: found.stored.size, actual: placed.placed.length, notPlaced: placed.missing }); note('preview_render', deps.renderCheck ? 'passed' : 'skipped', {}); }
          else { note('portrait_insert', 'failed', { expected: found.stored.size, actual: 0, reason: `The page did not render with the new portraits: ${renderReason}`, rolledBack: true }); note('preview_render', 'failed', { reason: renderReason }); }
          state = verifyPortraits(current, peopleOnPage(current, page), { known });
        }
        onEvent('recovery', 'completed', { stored: found.stored.size, remaining: found.remaining });
      }
    }
    const stillMissing = state.results.filter((item) => !item.ok);
    checks.portraits = { expected: state.expected, actual: state.actual, failure: null };
    note('final', stillMissing.length ? 'failed' : 'passed', { expected: state.expected, actual: state.actual });
    if (stillMissing.length) {
      const reasons = stillMissing.map((item) => {
        const recorded = lastFailures.get(item.name);
        return `${item.name}: ${recorded ? recorded.reason : item.problem}`;
      });
      const noSource = !explicit.length && !sources.length;
      const stage = [...lastFailures.values()][0]?.stage || (noSource ? 'portrait_candidates' : 'portrait_association');
      checks.portraits.failure = failure(stage, {
        expected: state.expected, actual: state.actual, attempts, recoveryAvailable: attempts < retries && !noSource,
        reason: `${stillMissing.length} portrait${stillMissing.length === 1 ? '' : 's'} could not be reliably tied to the people. ${reasons.slice(0, 4).join(' | ')}`,
        suggestedAction: noSource ? 'Give the address of the page that shows their photos, or upload the photos.' : 'Upload the missing photos, or try again to read the page another way.',
        needsUser: true, items: stillMissing.map((item) => item.name)
      });
    }
  }
  const outcome = evaluate(requirements, checks);
  return { files: current, outcome: { ...outcome, stages: ledger }, ledger };
}

module.exports = { STATES, RETRIES, peopleOnPage, verifyPortraits, placePortraits, recoverPortraits, relatedPages, evaluate, summarize, verifyAndRecover, failure };
