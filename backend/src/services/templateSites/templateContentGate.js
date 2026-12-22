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
const NOT_READ_KEYS = /^(?:href|src|to|url|link|source|id|key|icon|image|img|photo|className|class|layout|slug|path|route|type|variant|tone|color|colour)$/i;
/**
 * The texts of a list the page renders from data: `const items = ['56 libraries', '42 auditoriums']` shown with `{items.map(...)}`, and the
 * string values of its objects (`{ value: '181', label: 'Acres' }`). A visitor reads every one of them; links, paths and class names are not text.
 */
function renderedListValues(source) {
  const text = String(source);
  const out = [];
  for (const match of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\[/g)) {
    const name = match[1].replace(/\$/g, '\\$');
    if (!new RegExp(`[{(\\s]${name}\\s*(?:\\.(?:map|slice|filter|flatMap|forEach|join)\\b|\\[)`).test(text.slice(match.index + match[0].length))) continue;
    // The array's own text: up to its closing bracket (strings may hold brackets).
    let depth = 1; let at = match.index + match[0].length; let quote = '';
    for (; at < text.length && depth > 0; at += 1) {
      const char = text[at];
      if (quote) { if (char === '\\') at += 1; else if (char === quote) quote = ''; continue; }
      if (char === '\'' || char === '"' || char === '`') quote = char;
      else if (char === '[') depth += 1;
      else if (char === ']') depth -= 1;
    }
    const body = text.slice(match.index + match[0].length, at - 1);
    const offset = match.index + match[0].length;
    for (const item of body.matchAll(/(?:([A-Za-z_$][\w$]*)\s*:\s*)?(?:'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`([^`$]*)`)(?!\s*:)/g)) {
      const value = String(item[2] ?? item[3] ?? item[4] ?? '').replace(/\\(['"])/g, '$1').trim();
      if (!value || (item[1] && NOT_READ_KEYS.test(item[1])) || /^(?:https?:|mailto:|tel:|\/|#|\.\/)/.test(value) || !/[\p{L}\d]/u.test(value)) continue;
      out.push({ text: value, line: text.slice(0, offset + item.index).split('\n').length, heading: false });
    }
  }
  return out;
}

/**
 * Whether a record without a name or a figure (a statement: "The college's homepage describes integrated learning that builds
 * connections between foundational sciences and clinical understanding") is on the page. Only the words that carry the fact count:
 * not the words about where it was read ("homepage", "describes", "website") nor function words. A paraphrase that keeps what the
 * record says is shown; a page that leaves the record out is not.
 */
const RECORD_FILLER = new Set(['that', 'this', 'with', 'from', 'into', 'their', 'there', 'which', 'where', 'what', 'when', 'have', 'has', 'been', 'were', 'will', 'also', 'such', 'than', 'then', 'they', 'them', 'other', 'about', 'between', 'through', 'within', 'each', 'more', 'most', 'some', 'very', 'over', 'under',
  'homepage', 'website', 'page', 'pages', 'site', 'official', 'describes', 'described', 'describe', 'states', 'stated', 'says', 'mentions', 'mentioned', 'lists', 'listed', 'notes', 'according', 'reports', 'reported', 'claims', 'highlights', 'builds', 'provides', 'offers', 'includes', 'college', 'colleges', 'institution', 'organisation', 'organization']);
function proseRecordShown(record, visible) {
  const title = squash(record.title).split(' ').filter((token) => token.length >= 4);
  if (!title.length) return true;
  const carriers = [...new Set(title.filter((token) => !RECORD_FILLER.has(token)))];
  // A short title (a name of a thing: "Skills lab", "Central library") is shown when its words are.
  // A word is on the page in any of its forms (establishment / established, accredited / accreditation): the page words a fact its own way.
  const said = (token) => visible.includes(token) || (token.length >= 7 && visible.includes(token.slice(0, Math.max(5, token.length - 4))));
  if (title.length <= 5 || carriers.length <= 3) return title.filter(said).length / title.length >= 0.6;
  return carriers.filter(said).length / carriers.length >= 0.5;
}

/**
 * Whether a planned record is NOT on the page (the gate's rule, shared with the fact ledger so that the gate, the self-healing and the
 * repairs all judge a record the same way). `visible` is the page's visible text squashed; `visibleNumbers` the numbers it shows.
 */
function recordLost(record, visible, visibleNumbers) {
  const f = record.fields || {};
  // A record is on the page when what identifies it is: its name, its figure, or the words of its title (decided by what the record has, not by its kind).
  // A name is a name when it is short ("Dr. J. Kumutha", "Central library"). A whole sentence stored as the name is a statement:
  // it is on the page when what it states is, not when every one of its words is repeated.
  // The figures a record states (1,200 beds; 250 seats) are part of it: a record whose name is on the page without its figure is not shown.
  const figures = [...Object.entries(f).filter(([key, value]) => typeof value === 'number' && Number.isFinite(value) && value >= 100 && !/year|date|pin|code|phone/i.test(key)).map(([, value]) => digits(value)),
    ...(String(record.title).length < 118 ? (String(record.title).match(/\d[\d,]{2,}(?:\.\d+)?/g) || []).map(digits).filter((value) => value.length >= 3 && !/^(?:19|20)\d\d$/.test(value)) : [])];
  const figuresShown = figures.every((value) => visibleNumbers.has(value) || visibleNumbers.has(value.replace(/\.0+$/, '')));
  // The record's own statement written out on the page shows the record, however the record is labelled ("Establishment of X" is
  // shown by "X was established in 2008").
  // (Not for a person: a person is on the page by name. And every number of the statement, its year included, has to be there.)
  const stated = (String(record.summary || '').match(/\d[\d,]*(?:\.\d+)?/g) || []).map(digits).filter(Boolean);
  if (record.type !== 'person' && figuresShown && record.summary && squash(record.summary).split(' ').length >= 6 && stated.every((value) => visibleNumbers.has(value)) && proseRecordShown({ title: record.summary }, visible)) return false;
  if (typeof f.name === 'string' && f.name && squash(f.name).split(' ').length <= 6) {
    // The words of the name, without a note in brackets ("ICU beds (more than)"); a long word is matched by its stem (establishment / established).
    const tokens = squash(stripHonorific(f.name.replace(/\([^)]*\)/g, ' '))).split(' ').filter((token) => token.length >= 3);
    const shown = (token) => visible.includes(token) || (record.type !== 'person' && token.length >= 9 && visible.includes(token.slice(0, token.length - 4)));
    return !tokens.every(shown) || !figuresShown;
  }
  if (typeof f.name === 'string' && f.name) return !proseRecordShown(record, visible) || !figuresShown;
  if (f.value !== undefined && Number.isFinite(Number(f.value))) return !visibleNumbers.has(digits(f.value)) && !visibleNumbers.has(digits(f.value).replace(/\.0+$/, ''));
  return !proseRecordShown(record, visible);
}

const snippetsOf = (files) => files.flatMap((file) => {
  const seen = [...audit.visibleSnippets(file.content), ...figureNodes(file.content), ...boundValues(file.content)];
  const known = new Set(seen.map((item) => squash(item.text)));
  return [...seen, ...renderedListValues(file.content).filter((item) => !known.has(squash(item.text)))].map((item) => ({ ...item, path: file.path }));
});

/** What a page shows: its visible text (squashed), the numbers it shows, and its text snippets (the gate's own reading of the page). */
function pageView({ candidate, page, scope = null, baseline = [] }) {
  const files = ownedSources({ candidate, page, scope, baseline });
  const snippets = snippetsOf(files);
  const raw = snippets.map((item) => item.text).join('\n');
  return { visible: squash(raw), visibleNumbers: new Set((raw.match(/\d[\d,]*(?:\.\d+)?/g) || []).map(digits)), snippets };
}

/**
 * @param input { kb, architecture, candidate, baseline, page, scope, extraCorpus }
 * @returns issue[] (empty when the page passes)
 */
function problems({ kb = null, architecture = null, candidate, baseline = [], page, scope = null, extraCorpus = '', checkFiller = true, strict = false } = {}) {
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
    const lostRecords = [];
    let plannedCount = 0;
    let gutted = 0;
    for (const spec of architecture.sections) {
      const lost = spec.records.filter((record) => recordLost(record, visible, visibleNumbers));
      plannedCount += spec.records.length;
      // A section that lost most of what it was planned for is core content missing; a detail left out is not.
      if (lost.length / spec.records.length > 0.5) gutted += 1;
      if (lost.length && (strict || lost.length / spec.records.length > 0.2)) { absent.push(`${spec.title}: ${lost.slice(0, 4).map((record) => record.title).join('; ')}${lost.length > 4 ? ` and ${lost.length - 4} more` : ''}`); lostRecords.push(...lost.map((record) => ({ id: record.id, section: spec.title, layout: spec.layout }))); }
    }
    if (absent.length) out.push(Object.assign(issue('semantic', `Researched records are missing from the page: ${absent.join(' | ')}.`, { ...at, cause: 'Verified records of a planned section were left out or merged.', action: 'Add the missing records to their planned sections, in natural wording, with their names and figures as given.' }), { target: { kind: 'records', records: lostRecords }, soft: true,
      // Critical: core content is missing (a planned section without most of its records, or a third of all that was planned).
      // Otherwise a warning: the page is repaired once and then kept, and the owner is told what was left out.
      severity: gutted > 0 || lostRecords.length / Math.max(1, plannedCount) > 0.3 ? 'critical' : 'warning' }));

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
/** Whether a text, on its own, states one verified record (see reviewStandIns): the record is shown by it, the text says little beyond
 * the record's evidence, and its figures are all research figures. */
function statesVerifiedRecord(text, records, researchNumbers) {
  const visible = squash(text);
  const raw = String(text).match(/\d[\d,]*(?:\.\d+)?/g) || [];
  const numbers = new Set(raw.map(digits));
  if ([...numbers].some((value) => value && !/^(?:19|20)\d\d$/.test(value) && !researchNumbers.has(value))) return false;
  const words = visible.split(' ').filter((token) => token.length >= 4 && !RECORD_FILLER.has(token) && !/^\d/.test(token));
  if (!words.length) return false;
  return records.some((record) => {
    if (recordLost(record, visible, numbers)) return false;
    const evidence = squash(`${record.title || ''} ${record.summary || ''} ${record.quote || ''} ${record.context || ''} ${Object.values(record.fields || {}).join(' ')}`);
    const said = (token) => evidence.includes(token) || (token.length >= 7 && evidence.includes(token.slice(0, Math.max(5, token.length - 4))));
    return words.filter(said).length / words.length >= 0.6;
  });
}

async function reviewStandIns({ candidate, baseline = [], page, scope = null, ask = undefined, facts = '', supported = '', records = [], signal }) {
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
  // A text that IS a researched record (its title, its value, a sentence of its source) is not "unsupported", whatever the model thought
  // of it: the facts it was shown are an excerpt, the evidence is the whole.
  if (supported) {
    const known = ` ${squash(supported)} `;
    for (let index = flagged.length - 1; index >= 0; index -= 1) if (known.includes(` ${squash(flagged[index].item.text)} `)) flagged.splice(index, 1);
  }
  // A text that states a verified record in its own words is not unsupported either: it is protected when the record is shown by that
  // text alone (the gate's own rule), most of what the text says is in that record's evidence, and every figure in it is in the research.
  // So a paraphrase of a fact is kept, and a text that adds claims or figures of its own beside a fact is still flagged.
  if (records.length && flagged.length) {
    const researchNumbers = new Set((String(supported).match(/\d[\d,]*(?:\.\d+)?/g) || []).map(digits));
    for (let index = flagged.length - 1; index >= 0; index -= 1) {
      const text = flagged[index].item.text;
      if (statesVerifiedRecord(text, records, researchNumbers)) flagged.splice(index, 1);
    }
  }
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
/** A research record taken from the target's own websites: its official host (or a host of it), or a host named after it that names no other kind. */
function ownResearch(record, target, identity) {
  return (record.sources || []).some((source) => {
    let host = '';
    try { host = new URL(String(source?.url || source)).hostname.toLowerCase().replace(/^www\./, ''); } catch { return false; }
    const official = String(target.officialHost || '').replace(/^www\./, '');
    if (official && (host === official || host.endsWith(`.${official}`) || official.endsWith(`.${host}`))) return true;
    return target.words.some((word) => host.includes(word)) && !identity.hostConflicts(host, target);
  });
}

function identityProblems({ target, oldNames = [], corpus = '', facts = [], records = [], sectionText = null, candidate, baseline = [], page, scope = null, now = new Date() } = {}) {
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

  // A sister institution the target's OWN research states (the group's history "started in 1988 as Saveetha Dental College", the list of
  // the university's colleges) may be named by a text that says what that research says: a record of the target's own websites names it,
  // and every figure and year of the text is in such a record. A text that gives the other institution's figures, or names one no record
  // of the target's research names, is still blocked.
  const own = records.filter((record) => ownResearch(record, target, identity)).map((record) => {
    const evidence = ` ${squash(`${record.title || ''} ${record.summary || ''} ${record.quote || ''} ${record.context || ''} ${Object.values(record.fields || {}).join(' ')}`)} `;
    return { evidence, numbers: new Set((evidence.match(/\d[\d,]*(?:\.\d+)?/g) || []).map(digits)) };
  });
  // Every institution the text names ("the Saveetha School of Management and the Saveetha School of Law" is two), each without the
  // target's own words ("school of management"): a name of one word ("school") says nothing and is not enough on its own.
  const othersNamed = (text) => {
    const names = [];
    let rest = String(text);
    for (let found = identity.otherInstitutionIn(rest, target); found && names.length < 8; found = identity.otherInstitutionIn(rest, target)) {
      names.push(...found.split(/\s+(?:and|&)\s+(?:the\s+)?/i));
      rest = rest.replace(found, ' ');
    }
    return names.map((name) => squash(name).split(' ').filter((word) => !target.words.includes(word) && word !== 'the').join(' ')).filter(Boolean);
  };
  const statedSister = (text) => {
    if (!own.length) return false;
    const names = othersNamed(text);
    const distinct = names.filter((name) => name.split(' ').length >= 2);
    if (!distinct.length) return false;
    const numbers = (String(text).match(/\d[\d,]*(?:\.\d+)?/g) || []).map(digits).filter(Boolean);
    return distinct.every((name) => own.some((record) => record.evidence.includes(` ${name} `) && numbers.every((value) => record.numbers.has(value))));
  };
  const otherTexts = fresh.filter((text) => identity.otherInstitutionIn(text, target) && !statedSister(text));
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

/* ---- repetition and structure ---- */
const DUP_STOP = new Set(['the', 'and', 'for', 'with', 'its', 'has', 'have', 'are', 'was', 'were', 'that', 'this', 'from', 'into', 'also', 'our', 'your', 'you', 'their']);
const dupTokens = (text) => squash(text).split(' ').filter((word) => word.length >= 3 && !DUP_STOP.has(word));
const sentencesOf = (text) => String(text).split(/(?<=[.!?])\s+(?=\p{Lu}|\d)/u).map((part) => part.trim()).filter(Boolean);
/** The same statement in other words: nearly all content words shared, the same figures. */
function nearlySame(a, b) {
  const one = new Set(dupTokens(a)); const two = new Set(dupTokens(b));
  if (one.size < 5 || two.size < 5) return false;
  const numbers = (text) => (String(text).match(/\d[\d,]*(?:\.\d+)?/g) || []).map(digits).sort().join('|');
  if (numbers(a) !== numbers(b)) return false;
  const shared = [...one].filter((word) => two.has(word)).length;
  return shared / (one.size + two.size - shared) >= 0.85;
}
// An address: a postal code with a place around it, or a street line.
const ADDRESS = /[\p{L}][\p{L}\s.,'-]{6,}\b\d{5,6}\b|\b\d{1,4}[,\s]+[\p{L}\s.'-]{3,40}\b(?:road|street|avenue|nagar|lane|highway|boulevard)\b/iu;
// A postal code or a street line anywhere in the text: the key two statements of one address share.
const addressKey = (text) => { const code = String(text).match(/\b\d{5,6}\b/); if (code) return code[0]; const street = squash(text).match(/\b[a-z]+ (?:road|street|avenue|nagar|lane|highway|boulevard)\b/); return street ? street[0] : ''; };

/** Where each section of a page starts (its root <section>, <Section> or data-layout element), so a text is known by the section it is in. */
function sectionStarts(source) {
  const starts = [];
  String(source).split('\n').forEach((line, index) => { if (/<(?:section|Section)\b/.test(line)) starts.push(index + 1); });
  return starts;
}
const sectionAt = (starts, line) => { let at = 0; starts.forEach((start, index) => { if (line >= start) at = index + 1; }); return at; };

/**
 * Unnecessary repetition and structural mistakes of the page a change produced: the same sentence or paragraph twice, a heading twice,
 * one address stated more than once, the same statistic twice, one person presented in several sections, a section with a heading and
 * nothing under it. Judged in the page's own files only (the header, the footer and the menu are shared files: a phone number there AND
 * in the contact section is navigation, not repetition), and only for what the change introduced (repetition the page already had is
 * not this change's). Each problem names the texts, so it is repaired where it is.
 */
function duplicateProblems({ candidate, baseline = [], page, scope = null }) {
  const out = [];
  const own = (files) => (files || []).filter((file) => typeof file.content === 'string' && /\.(?:jsx|tsx)$/.test(file.path) && (scope?.owned ? scope.owned.has(file.path) : file.path === page.componentPath) && !/^src\/components\//.test(file.path));
  const before = own(baseline).flatMap((file) => audit.visibleSnippets(file.content).map((item) => item.text));
  const countIn = (list, test) => list.filter(test).length;
  for (const file of own(candidate)) {
    const at = { path: file.path, route: page.route };
    const shownAsText = audit.visibleSnippets(file.content);
    const snippets = [...shownAsText, ...renderedListValues(file.content).filter((item) => !shownAsText.some((other) => squash(other.text) === squash(item.text)))];
    const starts = sectionStarts(file.content);
    const add = (message, cause, action, texts, extra = {}) => out.push(Object.assign(issue('semantic', message, { ...at, cause, action }), { duplicate: true, severity: 'warning', soft: true, target: { kind: 'texts', texts: [...new Set(texts)].slice(0, 8) }, ...extra }));

    // Sentences and paragraphs: the same one, or the same in other words, more than once.
    const sentences = snippets.filter((item) => !item.heading).flatMap((item) => sentencesOf(item.text).map((text) => ({ text, line: item.line }))).filter((item) => dupTokens(item.text).length >= 5);
    const repeated = [];
    const taken = new Set();
    sentences.forEach((item, index) => {
      if (taken.has(index)) return;
      const twins = sentences.map((other, at2) => ({ other, at2 })).filter(({ other, at2 }) => at2 > index && !taken.has(at2) && (squash(other.text) === squash(item.text) || nearlySame(other.text, item.text)));
      if (!twins.length) return;
      twins.forEach(({ at2 }) => taken.add(at2));
      // Already so on the page before the change: not this change's repetition.
      if (countIn(before, (text) => sentencesOf(text).some((part) => squash(part) === squash(item.text))) >= 2) return;
      repeated.push({ text: item.text, times: twins.length + 1 });
    });
    if (repeated.length) add(`The page says the same thing more than once: ${repeated.slice(0, 4).map((item) => `"${item.text.slice(0, 110)}" (${item.times} times)`).join(', ')}.`, 'A sentence or paragraph was written again (a source statement repeated for each of its items, or content copied between sections).', 'Keep each statement once, in the section it belongs to. Where it stood for several facts, show each fact as its own item instead.', repeated.map((item) => item.text));

    // Headings.
    const headings = snippets.filter((item) => item.heading && squash(item.text).length >= 4);
    const twice = [...new Set(headings.map((item) => squash(item.text)))].filter((key) => headings.filter((item) => squash(item.text) === key).length > 1 && countIn(before, (text) => squash(text) === key) < 2);
    if (twice.length) add(`The page has the same heading more than once: ${twice.slice(0, 4).map((key) => `"${headings.find((item) => squash(item.text) === key).text}"`).join(', ')}.`, 'Two sections (or two blocks of one section) carry the same heading.', 'Give each section its own heading, or merge the two blocks into one section.', twice.map((key) => headings.find((item) => squash(item.text) === key).text));

    // One address, stated once in the page's own content.
    const addresses = snippets.filter((item) => ADDRESS.test(item.text) && addressKey(item.text));
    const keys = [...new Set(addresses.map((item) => addressKey(item.text)))].filter((key) => addresses.filter((item) => addressKey(item.text) === key).length > 1 && countIn(before, (text) => ADDRESS.test(text) && addressKey(text) === key) < 2);
    if (keys.length) add(`The page states the same address more than once: ${keys.slice(0, 2).map((key) => addresses.filter((item) => addressKey(item.text) === key).map((item) => `"${item.text.slice(0, 90)}"`).join(' and ')).join('; ')}.`, 'The address was written in two places of the page (for example from a list and again in a fixed block).', 'State the address once, in the contact or location section.', addresses.filter((item) => keys.includes(addressKey(item.text))).map((item) => item.text));

    // Statistics: the same figure with the same label twice (a short text that carries a number).
    const metrics = snippets.filter((item) => !item.heading && /\d/.test(item.text) && item.text.split(/\s+/).length <= 8 && dupTokens(item.text).length >= 2 && !ADDRESS.test(item.text) && !/@|https?:|\+?\d[\d\s()-]{7,}\d/.test(item.text));
    const sameMetric = [...new Set(metrics.map((item) => squash(item.text)))].filter((key) => metrics.filter((item) => squash(item.text) === key).length > 1 && countIn(before, (text) => squash(text) === key) < 2);
    if (sameMetric.length) add(`The page shows the same figure more than once: ${sameMetric.slice(0, 4).map((key) => `"${metrics.find((item) => squash(item.text) === key).text}"`).join(', ')}.`, 'A statistic was repeated in two places.', 'Show each figure once, where it belongs.', sameMetric.map((key) => metrics.find((item) => squash(item.text) === key).text));

    // A person presented in more than one section.
    const people = new Map();
    for (const item of snippets) for (const match of item.text.matchAll(NAME)) { const key = squash(stripHonorific(match[0])); if (key.length < 4) continue; const where = sectionAt(starts, item.line); people.set(key, { name: match[0].trim(), sections: new Set([...(people.get(key)?.sections || []), where]), texts: [...(people.get(key)?.texts || []), item.text] }); }
    const many = [...people.values()].filter((entry) => entry.sections.size > 1 && countIn(before, (text) => squash(text).includes(squash(stripHonorific(entry.name)))) < 2);
    if (many.length) add(`The same person is presented in more than one section: ${many.slice(0, 3).map((entry) => `"${entry.name}"`).join(', ')}.`, 'A person\'s details were repeated across sections.', 'Present each person once, in the section about the people; elsewhere at most name them in passing.', many.flatMap((entry) => entry.texts), { soft: true });

    // A section with a heading and nothing under it: no text, and nothing in its code that would render any (a component, a list
    // drawn from data, a picture).
    const emptyOf = (source) => {
      const all = String(source).split('\n');
      const begins = sectionStarts(source);
      const shown = audit.visibleSnippets(source);
      return begins.map((start, index) => {
        const end = (begins[index + 1] || all.length + 1) - 1;
        const inside = shown.filter((item) => item.line >= start && item.line <= end);
        if (!inside.length || !inside.every((item) => item.heading)) return null;
        const code = all.slice(start - 1, end).join('\n').replace(/<(?:section|Section|SectionHeading|h[1-6])\b[^>]*>/g, '');
        return /<[A-Z]\w*|<(?:img|video|ul|ol|table|form|iframe|svg|p|li|a|button)\b|\{[^}]*[\w)\]]\s*[}.(]/.test(code) ? null : inside[0].text;
      }).filter(Boolean);
    };
    const emptyBefore = new Set(own(baseline).flatMap((item) => emptyOf(item.content)).map(squash));
    const empty = emptyOf(file.content).filter((text) => !emptyBefore.has(squash(text)));
    if (empty.length) add(`The page has ${empty.length} section(s) with a heading and no content: ${empty.slice(0, 3).map((text) => `"${text}"`).join(', ')}.`, 'A section was started and left empty.', 'Fill the section from its researched records, or remove it.', empty);
  }
  return out;
}

module.exports = { duplicateProblems, renderedListValues, proseRecordShown, recordLost, pageView, statesVerifiedRecord, problems, identityProblems, finalReport, reviewStandIns, FILLER };
