/**
 * Content validation of a generated website against the research it was written from. Measured on the code the website really contains
 * (its visible wording), never on what the generator says it did:
 *
 *   empty-page / empty-section    a page (or a section) with no real wording
 *   irrelevant-page               a page whose wording is mostly not from the researched material (generic filler)
 *   unsupported-figure            a number, year or percentage the research does not contain (an invented statistic)
 *   unsupported-name              a person's name with a title (Dr., Prof....) the research does not contain
 *   repeated-paragraph            the same paragraph on two pages
 *   missing-organisation          the organisation's name is not on the home page
 *   unrelated-organisation        the name of another institution or company that the research never mentions
 *   no-sources                    no page of the site refers to where its facts come from
 */
const { numbersIn } = require('./verification');

const TEXT_FILE = /^src\/(?:pages|components|data)\/.+\.(?:jsx?|tsx?|json)$/i;
const norm = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// Class lists, including arbitrary values such as "[&>*]:w-[calc(33.333%-1rem)]" (their numbers are not facts).
const TAILWIND = /^[\w\s:\-/[\].%#!()&>*,+=_]+$/;

/** The visible wording of a source file: JSX text and sentence-like string literals (not class names, paths or code). */
function visibleWording(source) {
  const out = [];
  for (const match of String(source).matchAll(/>([^<>{}]{12,})</g)) out.push(match[1]);
  for (const match of String(source).matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n]){20,})\1/g)) {
    const text = match[2];
    const tokens = text.split(/\s+/);
    if (tokens.length < 4 || /^[./#]/.test(text) || /^https?:/.test(text) || /[{}=;]/.test(text) || /\$\{/.test(text)) continue;
    if (TAILWIND.test(text) && tokens.filter((token) => /[-:]/.test(token)).length / tokens.length > 0.5) continue;
    if (!/[a-z]{3}/i.test(text)) continue;
    out.push(text);
  }
  return out.map((text) => text.replace(/\s+/g, ' ').trim()).filter((text) => text.split(' ').length >= 4);
}

const sentences = (text) => String(text).replace(/\b(Dr|Prof|Mr|Mrs|Ms|Shri|Smt|St|No|Inc|Ltd|Pvt)\./g, '$1\u0001').split(/(?<=[.!?])\s+/).map((sentence) => sentence.replace(/\u0001/g, '.').trim()).filter((sentence) => sentence.length >= 60);

/**
 * @param files  the website's files
 * @param input  { plan (content plan), research (research object), organisation, pages: [{ name, route, componentPath }], now }
 * @returns {{ ok, issues: [{ kind, severity, page, message }], stats }}
 */
function validateContent(files, { plan, research, organisation = '', pages = [], now = new Date(), checkOrganisation = true, checkSources = true, request = '', knowledge = [] }) {
  const issues = [];
  const add = (kind, severity, page, message) => issues.push({ kind, severity, page: page || '', message });
  const corpus = [
    organisation, research?.organization?.name, research?.organization?.location, research?.organization?.type, research?.contact?.address, ...(research?.contact?.phones || []), ...(research?.contact?.emails || []),
    ...(research?.verifiedFacts || []).map((fact) => fact.claim), ...(research?.unverifiedFacts || []).map((fact) => fact.claim),
    ...(plan?.pages || []).flatMap((page) => page.sections.flatMap((section) => [section.heading, ...section.paragraphs, ...section.bullets])), ...(plan?.sources || []),
    // What the owner wrote in the request ("NIRF Management Ranking - 63") and what the official pages gave are sources too.
    String(request || ''), ...knowledge.map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry)))
  ].join(' ');
  const corpusNorm = norm(corpus);
  const corpusNumbers = new Set(numbersIn(corpus).flatMap((value) => [value, value.replace(/[+%]/g, '')]));
  const corpusWords = new Set(corpusNorm.split(' ').filter((word) => word.length > 3));
  const year = now.getFullYear();

  const byPath = new Map(files.map((file) => [file.path, file]));
  const perPage = [];
  const pageFiles = pages.length ? pages.map((page) => ({ name: page.name, route: page.route, path: page.componentPath })) : files.filter((file) => /^src\/pages\/.+\.jsx$/i.test(file.path)).map((file) => ({ name: file.path.replace(/^src\/pages\//, '').replace(/\.jsx$/, ''), route: '', path: file.path }));
  for (const page of pageFiles) {
    const file = byPath.get(page.path);
    const own = file ? visibleWording(file.content || '') : [];
    // The wording of the components and data the page imports counts as the page's own.
    const imports = [...String(file?.content || '').matchAll(/from\s+['"](\.\.?\/[^'"]+)['"]/g)].map((match) => match[1]);
    const text = [...own];
    for (const spec of imports) {
      const resolved = [spec, `${spec}.jsx`, `${spec}.js`, `${spec}.json`].map((candidate) => `src/${candidate.replace(/^\.\.\//, '').replace(/^\.\//, 'pages/')}`).find((candidate) => byPath.has(candidate));
      if (resolved && TEXT_FILE.test(resolved)) text.push(...visibleWording(byPath.get(resolved).content || ''));
    }
    perPage.push({ ...page, text: [...new Set(text)] });
  }

  for (const page of perPage) {
    const joined = page.text.join(' ');
    const wordCount = joined.split(/\s+/).filter(Boolean).length;
    if (wordCount < 25) { add('empty-page', 'blocking', page.name, `${page.name} has only ${wordCount} words of content.`); continue; }
    const significant = norm(joined).split(' ').filter((word) => word.length > 4);
    const known = significant.filter((word) => corpusWords.has(word)).length;
    if (significant.length >= 40 && known / significant.length < 0.3) add('irrelevant-page', 'advisory', page.name, `Only ${Math.round((known / significant.length) * 100)}% of the wording of ${page.name} comes from the researched material; the rest looks like generic filler.`);
    const unsupported = new Set();
    for (const text of page.text) {
      for (const value of numbersIn(text)) {
        const plain = value.replace(/[+%]/g, '');
        if (/^\d$/.test(plain) || corpusNumbers.has(value) || corpusNumbers.has(plain)) continue;
        if (/^(19|20)\d{2}$/.test(plain) && Math.abs(Number(plain) - year) <= 1) continue;
        unsupported.add(value);
      }
    }
    if (unsupported.size) add('unsupported-figure', 'blocking', page.name, `${page.name} states ${[...unsupported].slice(0, 6).join(', ')}, which the research does not contain.`);
    const names = new Set();
    for (const text of page.text) for (const match of text.matchAll(/\b(?:Dr|Prof|Mr|Mrs|Ms|Shri|Smt)\.?\s+(?:[A-Z][\w.'-]*\s?){1,4}/g)) {
      const core = norm(match[0].replace(/^(?:Dr|Prof|Mr|Mrs|Ms|Shri|Smt)\.?\s+/, ''));
      if (core.length >= 3 && !corpusNorm.includes(core)) names.add(match[0].trim());
    }
    if (names.size) add('unsupported-name', 'blocking', page.name, `${page.name} names ${[...names].slice(0, 4).join(', ')}, who is not in the research.`);
    const others = new Set();
    for (const text of page.text) for (const match of text.matchAll(/\b(?:[A-Z][\w&'.-]+\s){1,4}(?:University|College|Hospital|Institute|Foundation|Corporation|Technologies|Pvt\.? Ltd|Ltd|Inc|School|Academy)\b/g)) {
      const name = norm(match[0]);
      if (name && !corpusNorm.includes(name) && !norm(organisation).includes(name)) others.add(match[0].trim());
    }
    if (others.size) add('unrelated-organisation', 'advisory', page.name, `${page.name} mentions ${[...others].slice(0, 3).join(', ')}, which the research never mentions.`);
  }

  // The same paragraph on two pages.
  const seen = new Map();
  for (const page of perPage) {
    for (const sentence of page.text.flatMap(sentences)) {
      const key = norm(sentence);
      if (seen.has(key) && seen.get(key) !== page.name) add('repeated-paragraph', 'advisory', page.name, `"${sentence.slice(0, 70)}…" is on ${seen.get(key)} and on ${page.name}.`);
      else seen.set(key, page.name);
    }
  }
  const home = perPage.find((page) => page.route === '/') || perPage[0];
  if (checkOrganisation && home && organisation && !norm(home.text.join(' ')).includes(norm(organisation).split(' ')[0])) add('missing-organisation', 'blocking', home.name, `The name "${organisation}" is not on the home page.`);
  const allText = files.filter((file) => /^src\//.test(file.path) && typeof file.content === 'string').map((file) => file.content).join('\n');
  if (checkSources && (plan?.sources || []).length && !(plan.sources.some((url) => { try { return allText.includes(new URL(url).hostname.replace(/^www\./, '')); } catch { return false; } }) || /\bsources?\b/i.test(allText))) add('no-sources', 'advisory', '', 'No page refers to where its facts come from.');
  const blocking = issues.filter((issue) => issue.severity === 'blocking');
  return { ok: blocking.length === 0, issues, stats: { pages: perPage.length, words: perPage.reduce((sum, page) => sum + page.text.join(' ').split(/\s+/).filter(Boolean).length, 0), blocking: blocking.length, advisory: issues.length - blocking.length } };
}

module.exports = { validateContent, visibleWording };
