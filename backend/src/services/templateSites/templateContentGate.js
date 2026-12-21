/**
 * The content-quality gate of a generated page, run on the candidate files before they are accepted (inside the same repair loop as every
 * other check, so a failure sends the writer back with the exact problem):
 *
 *   placeholders   no stand-in content: "coming soon", "details will be confirmed", a placeholder milestone or award, [brackets], lorem ipsum
 *   grounding      every figure and every named person on the page is in the research (the knowledge base), not in the writer's memory
 *   architecture   the sections that were planned are there, each with its layout (data-layout), and each shows its records
 *   variety        the page is not one repeated arrangement
 *   pictures       no empty or placeholder picture frame
 *
 * It judges what a visitor reads and sees (visible text and markup), never routes, identifiers or class names.
 */
const audit = require('./templateContentAudit');
const { issue } = require('./templateValidationService');
const { corpusOf, stripHonorific } = require('../ai/research/knowledgeBase');

// Stand-in wording is configurable policy (src/config/standinPatterns.json, or TEMPLATE_STANDIN_PATTERNS_FILE); the structural cases are built in.
const loadPatterns = () => {
  try {
    const file = process.env.TEMPLATE_STANDIN_PATTERNS_FILE || require('node:path').join(__dirname, '../../config/standinPatterns.json');
    const parsed = JSON.parse(require('node:fs').readFileSync(file, 'utf8'));
    return (Array.isArray(parsed.patterns) ? parsed.patterns : []).filter((item) => typeof item === 'string' && item.length < 300);
  } catch { return []; }
};
const FILLER = new RegExp([...loadPatterns(), '\\blorem ipsum\\b', '\\{\\{[^}\\n]{1,60}\\}\\}', '\\[[A-Za-z][^\\]\\n]{2,60}\\]'].map((source) => `(?:${source})`).join('|'), 'i');
const NAME = /\b(?:Dr|Prof|Mr|Mrs|Ms|Shri|Smt|Sri)\.?\s+(?:[A-Z][\w.'’-]*\s?){1,4}/g;
const squash = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const digits = (value) => String(value).replace(/[^\d.]/g, '');

const ownedSources = ({ candidate, page, scope, baseline }) => {
  const known = new Set((baseline || []).map((file) => file.path));
  const paths = new Set([page.componentPath, ...(scope?.ownOnly || []), ...(scope?.pageFiles || []).filter((path) => scope?.owned?.has(path)), ...candidate.filter((file) => !known.has(file.path) && /^src\//.test(file.path)).map((file) => file.path)]);
  return candidate.filter((file) => paths.has(file.path) && typeof file.content === 'string' && /\.(?:jsx?|tsx?)$/.test(file.path));
};

/** Figures shown on their own (<p>4,812</p>, value="4,812", { value: '4,812' }): text with no letters, which the wording reader skips, but a visitor reads. */
function figureNodes(source) {
  const out = [];
  for (const match of String(source).matchAll(/>\s*([^<>{}]*\d[^<>{}]*?)\s*</g)) out.push(match[1]);
  for (const match of String(source).matchAll(/\{\s*['"`]([^'"`\n]{0,40}\d[^'"`\n]{0,40})['"`]\s*\}/g)) out.push(match[1]);
  for (const match of String(source).matchAll(/\b(?:value|number|stat|count|figure|total|amount)\s*[:=]\s*\{?\s*['"`]?(\d[\d,.]*[^'"`,}\n]{0,12})/g)) out.push(match[1]);
  return out.map((text) => ({ text: text.trim(), line: 0, heading: false })).filter((item) => item.text);
}
/**
 * Facts a visitor reads that are not written as text: a constant the page renders (`const established = 1968;` shown as `{established}`
 * or inside `\`since \${established}\``), and the fixed words of a template literal around such values. Without these a year or a figure
 * kept in a variable would escape every check.
 */
function boundValues(source) {
  const text = String(source);
  const out = [];
  for (const match of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:(['"])([^'"\n]{1,200})\2|(-?\d[\d_,.]*))\s*;/g)) {
    const name = match[1].replace(/\$/g, '\\$');
    if (new RegExp(`\\$\\{\\s*${name}\\s*\\}|\\{\\s*${name}\\s*\\}`).test(text)) out.push(String(match[3] ?? match[4]).replace(/_/g, ''));
  }
  for (const match of text.matchAll(/`([^`]*\$\{[^`]*)`/g)) {
    const words = match[1].replace(/\$\{[^}]*\}/g, ' ').replace(/\s+/g, ' ').trim();
    if (/\p{L}{3,}/u.test(words) && !/^[\w:/.-]+(?:\s+[\w:/.[\]-]+)*$/.test(words.replace(/[\p{L}\s.,!?'’-]/gu, '') || 'x') && !/(?:^|\s)(?:[a-z]+-[\w-]+|\w+:\w+)/.test(words)) out.push(words);
  }
  return out.map((value) => ({ text: value, line: 0, heading: false }));
}
const snippetsOf = (files) => files.flatMap((file) => [...audit.visibleSnippets(file.content), ...figureNodes(file.content), ...boundValues(file.content)].map((item) => ({ ...item, path: file.path })));

/**
 * @param input { kb, architecture, candidate, baseline, page, scope, extraCorpus }
 * @returns issue[] (empty when the page passes)
 */
function problems({ kb = null, architecture = null, candidate, baseline = [], page, scope = null, extraCorpus = '', checkFiller = true } = {}) {
  const out = [];
  const files = ownedSources({ candidate, page, scope, baseline });
  if (!files.length) return out;
  const before = new Set(snippetsOf(ownedSources({ candidate: baseline, page, scope, baseline: [] })).map((item) => squash(item.text)));
  const fresh = snippetsOf(files).filter((item) => !before.has(squash(item.text)));
  const at = { path: page.componentPath, route: page.route };

  if (checkFiller) {
    const fullHoles = [...new Set(fresh.filter((item) => FILLER.test(item.text) && !/^\s*[a-z_$][\w$.]*\s*$/.test(item.text)).map((item) => item.text))];
    const holes = fullHoles.map((item) => item.slice(0, 80));
    if (holes.length) out.push(Object.assign(issue('semantic', `The page contains stand-in content instead of real content: ${holes.slice(0, 4).map((item) => `"${item}"`).join(', ')}.`, { ...at, cause: 'A section was filled with a placeholder because no verified information was available.', action: 'Delete every such entry. A section, card, timeline entry, award or statistic exists only when a researched record backs it; fewer entries (or no section) is correct.' }), { heal: { kind: 'texts', texts: fullHoles } }));
  }

  if (kb?.records?.length) {
    const corpus = `${corpusOf(kb)}\n${extraCorpus}`;
    const known = squash(corpus);
    const numbers = new Set((corpus.match(/\d[\d,]*(?:\.\d+)?/g) || []).map(digits));
    const unknownNumbers = [];
    const unknownNames = [];
    const unknownTexts = new Set();
    for (const item of fresh) {
      for (const match of item.text.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
        const raw = match[0];
        const value = digits(raw);
        if (!value || (!raw.includes(',') && value.replace('.', '').length < 3)) continue;
        if (/^(?:19|20)\d\d$/.test(value) || numbers.has(value)) continue;
        unknownNumbers.push(raw); unknownTexts.add(item.text);
      }
      for (const match of item.text.matchAll(NAME)) {
        const tokens = squash(stripHonorific(match[0])).split(' ').filter((token) => token.length >= 3);
        if (tokens.length && !tokens.every((token) => known.includes(token))) { unknownNames.push(match[0].trim()); unknownTexts.add(item.text); }
      }
    }
    if (unknownNumbers.length) out.push(Object.assign(issue('semantic', `The page states figures that are not in the research: ${[...new Set(unknownNumbers)].slice(0, 6).map((item) => `"${item}"`).join(', ')}.`, { ...at, cause: 'A statistic was written from memory or estimated.', action: 'Use only the figures of the researched records, exactly as given (with their unit, source and date). Remove any other figure.' }), { heal: { kind: 'texts', texts: [...unknownTexts] } }));
    if (unknownNames.length) out.push(Object.assign(issue('semantic', `The page names people who are not in the research: ${[...new Set(unknownNames)].slice(0, 5).map((item) => `"${item}"`).join(', ')}.`, { ...at, cause: 'A person or designation was invented or taken from memory.', action: 'Name only the people of the researched records, with the designation the record gives.' }), { heal: { kind: 'texts', texts: [...unknownTexts] } }));
  }

  if (architecture?.sections?.length) {
    const source = files.map((file) => file.content).join('\n');
    const visible = squash(snippetsOf(files).map((item) => item.text).join('\n'));
    const visibleNumbers = new Set((snippetsOf(files).map((item) => item.text).join('\n').match(/\d[\d,]*(?:\.\d+)?/g) || []).map(digits));
    const missingLayouts = architecture.sections.filter((spec) => !new RegExp(`data-layout\\s*=\\s*(?:"|'|\\{\\s*['"\`])${spec.layout}\\b`).test(source));
    if (missingLayouts.length) out.push(Object.assign(issue('semantic', `The planned sections are not built with their layouts: ${missingLayouts.map((spec) => `"${spec.title}" (${spec.layout})`).join(', ')}.`, { ...at, cause: 'The content architecture was not followed.', action: `Build each planned section with its layout and put data-layout="<layout>" on its root element: ${missingLayouts.map((spec) => `${spec.title}: ${spec.layout}`).join('; ')}.` }), { soft: true }));

    const absent = [];
    for (const spec of architecture.sections) {
      const lost = spec.records.filter((record) => {
        const f = record.fields;
        // A record is on the page when what identifies it is: its name, its figure, or the words of its title (decided by what the record has, not by its kind).
        if (typeof f.name === 'string' && f.name) { const tokens = squash(stripHonorific(f.name)).split(' ').filter((token) => token.length >= 3); return !tokens.every((token) => visible.includes(token)); }
        if (f.value !== undefined && Number.isFinite(Number(f.value))) return !visibleNumbers.has(digits(f.value)) && !visibleNumbers.has(digits(f.value).replace(/\.0+$/, ''));
        const title = squash(record.title).split(' ').filter((token) => token.length >= 4);
        return title.length ? title.filter((token) => visible.includes(token)).length / title.length < 0.6 : false;
      });
      if (lost.length && lost.length / spec.records.length > 0.2) absent.push(`${spec.title}: ${lost.slice(0, 4).map((record) => record.title).join('; ')}${lost.length > 4 ? ` and ${lost.length - 4} more` : ''}`);
    }
    if (absent.length) out.push(Object.assign(issue('semantic', `Researched records are missing from the page: ${absent.join(' | ')}.`, { ...at, cause: 'Verified records of a planned section were left out or merged.', action: 'Show every record of each planned section, exactly as given in the CONTENT ARCHITECTURE.' }), { soft: true }));

    const order = [...source.matchAll(/data-layout\s*=\s*(?:"|'|\{\s*['"`])([a-z-]+)/g)].map((match) => match[1]);
    const distinct = new Set(order);
    const runs = order.some((layout, index) => index >= 2 && layout === order[index - 1] && layout === order[index - 2]);
    if ((architecture.sections.length >= 3 && distinct.size < Math.min(3, architecture.sections.length)) || runs) out.push(Object.assign(issue('semantic', `The page repeats one arrangement (${[...distinct].join(', ') || 'none'}): its sections look the same.`, { ...at, cause: 'Every content type was put into the same component.', action: 'Use the layout planned for each section; different content types are arranged differently.' }), { soft: true }));

    const frames = [...source.matchAll(/<img\b[^>]*>/gi)].map((match) => match[0]).filter((tag) => !/\bsrc\s*=\s*(?:\{[^}]+\}|"[^"]+"|'[^']+')/.test(tag) || /\bsrc\s*=\s*(?:"(?:#|)"|'(?:#|)')/.test(tag) || /\/(?:images\/(?:slot-|card-|hero)|assets\/images\/placeholder)|placeholder|via\.placeholder|placehold/i.test(tag));
    if (frames.length) out.push(Object.assign(issue('assets', `The page has ${frames.length} empty or placeholder picture frame(s).`, { ...at, cause: 'A picture frame was drawn without a real picture.', action: 'Remove every <img> that has no real, relevant picture and use the image-free layout for that section.' }), { soft: true, heal: { kind: 'frames' } }));
  }
  return out;
}

/**
 * A model reads the text that is new on the page next to the research facts and flags what is stand-in content (a placeholder, filler that states
 * nothing specific, an entry nothing backs) or a claim the facts do not support, in any language. Flagged lines carry the remedy: they are removed.
 * Without a model nothing is flagged here (the structural and configured cues above still apply).
 */
const REVIEW_SYSTEM = `You check text on a website against the facts it must be based on. Answer JSON only: {"flagged":[{"index":3,"why":"..."}]}.
Flag a numbered text ONLY when it is clearly one of: (a) a placeholder or stand-in (it says something is to come, to be confirmed, a sample, or is a template line); (b) filler that states nothing specific about the subject; (c) a statement of fact (a number, a name, a date, an award, a ranking, a position) that the FACTS do not support. Do NOT flag normal headings, navigation, button labels, short connecting text or descriptions that fit the facts. When unsure, do not flag.`;
function defaultAsk() {
  const openrouter = require('../ai/openrouterService');
  return async (system, user, { signal } = {}) => String((await openrouter.generateCompletion([{ role: 'system', content: system }, { role: 'user', content: user }], { temperature: 0, max_tokens: 1200, response_format: false, reasoning: { effort: 'low', exclude: true }, timeout: 60000, signal }))?.content || '');
}
async function reviewStandIns({ candidate, baseline = [], page, scope = null, ask = undefined, facts = '', signal }) {
  if (ask === undefined) ask = process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY !== 'your_openrouter_api_key' && String(process.env.TEMPLATE_STANDIN_REVIEW || 'on').toLowerCase() !== 'off' ? defaultAsk() : null;
  if (!ask) return [];
  const files = ownedSources({ candidate, page, scope, baseline });
  const before = new Set(snippetsOf(ownedSources({ candidate: baseline, page, scope, baseline: [] })).map((item) => squash(item.text)));
  const fresh = [...new Map(snippetsOf(files).filter((item) => !before.has(squash(item.text)) && item.text.split(/\s+/).length >= 4).map((item) => [squash(item.text), item])).values()].slice(0, 70);
  if (!fresh.length) return [];
  let parsed = null;
  try { parsed = JSON.parse((String(await ask(REVIEW_SYSTEM, `FACTS:\n${String(facts).slice(0, 7000)}\n\nTEXTS:\n${fresh.map((item, index) => `${index}. ${item.text.slice(0, 220)}`).join('\n')}`, { signal })).match(/\{[\s\S]*\}/) || ['{}'])[0]); }
  catch (error) { if (signal?.aborted) throw error; return []; }
  const flagged = (Array.isArray(parsed?.flagged) ? parsed.flagged : []).map((item) => ({ item: fresh[Number(item?.index)], why: String(item?.why || '').slice(0, 160) })).filter((entry) => entry.item);
  if (!flagged.length) return [];
  return [Object.assign(issue('semantic', `The page contains text that is stand-in or not supported by the research: ${flagged.slice(0, 4).map((entry) => `"${entry.item.text.slice(0, 80)}"`).join(', ')}.`, { path: page.componentPath, route: page.route, cause: flagged[0].why || 'Content was written that nothing researched backs.', action: 'Remove it, or replace it with what the researched records say.' }), { heal: { kind: 'texts', texts: flagged.map((entry) => entry.item.text) } })];
}

/**
 * The identity gate of a rewrite FOR a named organisation (a section or page rewritten from a template's old organisation, "About
 * Meadowvale Hospital" -> "About Saveetha Medical College"). It judges only the text this change wrote (the untouched sections are not
 * this change's), and every problem it finds is blocking: the writer is sent back with it, and a page that still has it is not saved.
 *
 *   old organisation   the template's old organisation (its distinctive name words) is still named
 *   other institution  another institution of the target's family is named (Saveetha Engineering College for Saveetha Medical College)
 *   names              a person (Dr. / Prof. ... or a name the research never gives) who is not in the research or the owner's words
 *   years              a year that is not in the research or the owner's words (an establishment year kept from the template)
 *   figures            a statistic (a number of 2+ digits, a %, a "40+") that is not in the research or the owner's words
 *
 * @param input { target: identity.targetOf(...), oldNames: [names of the template's organisation], corpus: research + owner text, candidate, baseline, page, scope }
 */
function identityProblems({ target, oldNames = [], corpus = '', facts = [], sectionText = null, candidate, baseline = [], page, scope = null, now = new Date() } = {}) {
  const identity = require('../ai/research/identity');
  if (!target?.name) return [];
  const files = ownedSources({ candidate, page, scope, baseline });
  if (!files.length) return [];
  const before = new Set(snippetsOf(ownedSources({ candidate: baseline, page, scope, baseline: [] })).map((item) => squash(item.text)));
  // What this rewrite is answerable for: the text it wrote, and the old text it KEPT in what it rewrites (the ticked section's own texts,
  // as the studio sent them; the whole page when no section was ticked). The other sections are not this change's.
  const section = sectionText === null ? null : squash(sectionText);
  const kept = snippetsOf(files).filter((item) => before.has(squash(item.text)) && squash(item.text).length >= 4 && (section === null || section.includes(squash(item.text))));
  const fresh = [...new Set([...snippetsOf(files).filter((item) => !before.has(squash(item.text))), ...kept].map((item) => item.text))];
  if (!fresh.length) return [];
  const known = squash(`${corpus} ${target.name}`);
  const knownNumbers = new Set((String(corpus).match(/\d[\d,]*(?:\.\d+)?/g) || []).map(digits).map((value) => value.replace(/\.0+$/, '')));
  const at = { path: page.componentPath, route: page.route };
  const out = [];
  // Each problem carries the texts that state it: code can remove them (the fact is then omitted, never replaced by a stand-in).
  const block = (message, cause, action, texts = []) => out.push(Object.assign(issue('semantic', message, { ...at, cause, action }), { identity: true, ...(texts.length ? { heal: { kind: 'texts', texts: [...new Set(texts)] } } : {}) }));

  // The template's old organisation: its distinctive words (not words the target's own name shares).
  const oldWords = [...new Set(oldNames.flatMap((name) => identity.distinctiveWords(name)))].filter((word) => !target.words.includes(word) && !known.split(' ').includes(word));
  const oldHits = fresh.filter((text) => oldWords.some((word) => new RegExp(`\\b${word}\\b`, 'i').test(text)));
  if (oldHits.length) block(`The rewritten content still names the template's old organisation (${oldNames.filter(Boolean).join(', ')}): ${oldHits.slice(0, 3).map((text) => `"${text.slice(0, 90)}"`).join(', ')}.`,
    'Content of the organisation the template described was kept.', `Write this for ${target.name} only: replace or remove every mention of the old organisation, its people, figures and history.`, oldHits);

  const otherTexts = fresh.filter((text) => identity.otherInstitutionIn(text, target));
  const others = [...new Set(otherTexts.map((text) => identity.otherInstitutionIn(text, target)))];
  if (others.length) block(`The content describes another institution, not ${target.name}: ${others.slice(0, 3).map((name) => `"${name}"`).join(', ')}.`,
    'A fact about a similarly named institution was used.', `Remove everything about ${others.join(', ')}; state only what the research says about ${target.name}.`, otherTexts);

  const names = new Set();
  const nameTexts = [];
  for (const text of fresh) for (const match of text.matchAll(NAME)) {
    const tokens = squash(stripHonorific(match[0])).split(' ').filter((token) => token.length >= 3);
    if (tokens.length && !tokens.every((token) => known.includes(token))) { names.add(match[0].trim()); nameTexts.push(text); }
  }
  if (names.size) block(`The content names people who are not in the research: ${[...names].slice(0, 5).map((name) => `"${name}"`).join(', ')}.`,
    'A person or a leader was invented or kept from the template.', 'Remove every person the research does not name; describe the role without a name instead.', nameTexts);

  // A figure next to the same thing a verified fact measures ("1,500 beds" where the evidence says 1,700 beds) contradicts that fact: the
  // repair is told which fact holds the right value.
  const contradictions = [];
  const contradictionOf = (figure, after) => {
    const nouns = (String(after).toLowerCase().match(/[a-z]{4,}/g) || []).slice(0, 3).map((word) => word.slice(0, 5));
    if (!nouns.length) return;
    const fact = facts.find((item) => /\d/.test(item.value) && nouns.some((noun) => item.value.toLowerCase().includes(noun)));
    if (fact) contradictions.push(`"${figure}" contradicts [${fact.id}] "${fact.value.slice(0, 120)}"`);
  };
  const year = now.getFullYear();
  const years = new Set();
  const figures = new Set();
  const yearTexts = [];
  const figureTexts = [];
  for (const text of fresh) {
    // Not statistics: "24/7", an academic year's second half ("2023-24"), an ordinal ("21st century").
    const plain = text.replace(/\b24\s*[x×/]\s*7\b/gi, ' ').replace(/\b((?:19|20)\d\d)\s*[-–/]\s*\d{2}\b/g, '$1').replace(/\b\d+(?:st|nd|rd|th)\b/gi, ' ');
    for (const match of plain.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
      const value = digits(match[0]).replace(/\.0+$/, '');
      if (!value || knownNumbers.has(value)) continue;
      if (/^(?:1[5-9]|20)\d\d$/.test(value) && !match[0].includes(',')) { if (Math.abs(Number(value) - year) > 1) { years.add(value); yearTexts.push(text); } continue; }
      if (value.replace('.', '').length >= 2) { figures.add(match[0]); figureTexts.push(text); contradictionOf(match[0], plain.slice(match.index + match[0].length, match.index + match[0].length + 40)); }
    }
  }
  if (years.size) block(`The content states years that are not in the research: ${[...years].slice(0, 6).join(', ')}.`,
    'An establishment year or a date was invented or kept from the template.', 'Remove every year the research does not give (say what happened without a date, or leave it out).', yearTexts);
  if (figures.size) block(`The content states figures that are not in the research: ${[...figures].slice(0, 6).map((value) => `"${value}"`).join(', ')}.${contradictions.length ? ` ${contradictions.slice(0, 3).join('; ')}.` : ''}`,
    contradictions.length ? 'A figure contradicts the verified evidence.' : 'A statistic was invented or kept from the template.', contradictions.length ? 'Use the value of the verified fact named above, exactly, or remove the figure.' : 'Remove every figure the research does not give; describe without numbers instead.', figureTexts);
  return out;
}

/** The final report of a generated page: research, content, interface and meaning, as checks with their result. */
function finalReport({ kb = null, architecture = null, candidate, baseline = [], page, scope = null, extraCorpus = '' }) {
  const issues = problems({ kb, architecture, candidate, baseline, page, scope, extraCorpus });
  const has = (pattern) => issues.some((item) => pattern.test(item.message));
  const stats = kb?.stats || {};
  const checks = [
    { group: 'research', check: 'multiple relevant pages were inspected', ok: (stats.pages || 0) >= 3, detail: `${stats.pages || 0} page(s)` },
    { group: 'research', check: 'official sources were used', ok: (stats.official || 0) >= 1, detail: `${stats.official || 0} official` },
    { group: 'research', check: 'independent sources were checked', ok: (stats.external || 0) >= 1, detail: `${stats.external || 0} external` },
    { group: 'research', check: 'every record keeps its source', ok: !(kb?.records || []).some((record) => !record.sources.length), detail: `${stats.records || 0} record(s)` },
    { group: 'research', check: 'duplicates were merged and conflicts kept unresolved', ok: true, detail: `${stats.duplicatesMerged || 0} merged, ${stats.conflicts || 0} conflict(s)` },
    { group: 'content', check: 'people are separate from figures', ok: !has(/names people|turns the name/), detail: '' },
    { group: 'content', check: 'no placeholder or stand-in content', ok: !has(/stand-in content/), detail: '' },
    { group: 'content', check: 'every figure and name is in the research', ok: !has(/not in the research/), detail: '' },
    { group: 'ui', check: 'planned sections are built with their layouts', ok: !has(/layouts/), detail: `${(architecture?.sections || []).map((spec) => spec.layout).join(', ')}` },
    { group: 'ui', check: 'section layouts are varied', ok: !has(/repeats one arrangement/), detail: '' },
    { group: 'ui', check: 'no empty or placeholder picture frames', ok: !has(/picture frame/), detail: '' },
    { group: 'semantic', check: 'researched records are on the page', ok: !has(/records are missing/), detail: '' }
  ];
  return { ok: checks.every((item) => item.ok || item.group === 'research') && !issues.length, checks, issues: issues.map((item) => item.message), at: new Date().toISOString() };
}

module.exports = { problems, identityProblems, finalReport, reviewStandIns, FILLER };
