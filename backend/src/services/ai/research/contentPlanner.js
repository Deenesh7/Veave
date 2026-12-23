/**
 * Content understanding and mapping: the researched material becomes the copy of the website's pages.
 *
 *   1. The model is given the verified findings (with ids and sources), the cleaned text of the pages that were read (with ids), the
 *      conflicts and what is missing, and arranges them into the pages and sections THIS organisation needs, writing professional copy.
 *      Every section names the findings / text blocks it is built from.
 *   2. Every section is then checked by rules: its references must exist, every number and every personal name in its copy must be in the
 *      material it cites (a sentence that adds one is removed), repeated paragraphs are dropped, empty sections and pages are dropped, and
 *      the sources of each section and page are derived from what it really cites. The model's word that something is verified is not used.
 *   3. Without a model, the findings are mapped to pages by rule (their wording is kept as it is).
 * Facts stay facts (basis "verified"); wording that connects them is "inferred" and may contain no new figure or name; what the research did not
 * find is listed as missing; conflicting sources are shown with both values or left out.
 */
const { numbersIn } = require('./verification');
const { labelOf } = require('./browser/researchObject');

const norm = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const words = (value) => new Set(norm(value).split(' ').filter((word) => word.length > 3));
const jaccard = (a, b) => { const A = words(a); const B = words(b); if (!A.size || !B.size) return 0; let shared = 0; for (const word of A) if (B.has(word)) shared += 1; return shared / (A.size + B.size - shared); };
// A title or an abbreviation (Dr., Prof., St., No.) does not end a sentence.
const ABBREVIATION = /\b(Dr|Prof|Mr|Mrs|Ms|Shri|Smt|Sri|St|No|Vs|Inc|Ltd|Pvt|Co)\./g;
const sentencesOf = (text) => String(text || '').replace(ABBREVIATION, '$1\u0001').split(/(?<=[.!?])\s+(?=[A-Z0-9“"'])/).map((sentence) => sentence.replace(/\u0001/g, '.').trim()).filter(Boolean);
const NAME = /\b(?:Dr|Prof|Mr|Mrs|Ms|Shri|Smt|Sri)\.?\s+(?:[A-Z][\w.'-]*\s?){1,4}/g;

const SYSTEM = `You are the content editor of a website. You receive what a research browser really read about an organisation: VERIFIED FACTS (each with an id and its source page) and the cleaned TEXT BLOCKS of the pages it read (each with an id). You arrange them into the pages of the organisation's website and write the copy.

Answer JSON only:
{"pages":[{"name":"Home","route":"/","purpose":"one line","sections":[{"heading":"...","paragraphs":["..."],"bullets":["..."],"factIds":["F3"],"blockIds":["B7"],"basis":"verified|inferred"}]}],"missing":["what a visitor would expect but the material does not contain"],"conflicts":["any disagreement between sources you noticed"]}

RULES
- Decide the pages and sections from what THIS organisation is and what the material contains (a college, a hospital, a software company and a restaurant need different pages). Typical pages are Home, About, then the pages of what the organisation offers, its facilities or products, people, achievements or news, and Contact: include a page only when the material gives it real content.
- Every statement of fact (a name, a date, a number, a programme, an accreditation, an award, an address) must come from the facts or blocks you cite in factIds / blockIds of that section. Never use anything you know from elsewhere.
- Write in a professional, readable voice and in your own words, but keep every name, date, figure and term exactly as the material gives it. Do not add a number, a name, a ranking or a claim that is not there. Do not use filler ("a legacy of excellence") that says nothing the material does not support.
- basis "verified" = the copy only restates what the cited facts/blocks say. basis "inferred" = connecting or summarising wording that adds no new fact. Never present a guess as a fact.
- When two sources disagree, state both values with their sources in the copy, or leave the point out, and list it in "conflicts".
- A section with nothing real to say is not written: list what is missing in "missing" instead. A page of one thin section is merged into another page.
- Do not repeat a paragraph on two pages. Headings are specific ("Founded in 1962 by ...", "Our departments"), not generic.
- ${require('../../context/untrustedText').READER_RULE}`;

const parse = (text) => { try { return JSON.parse((String(text).match(/\{[\s\S]*\}/) || ['{}'])[0]); } catch { return null; } };
const hostPath = (url) => { try { const u = new URL(url); return `${u.hostname.replace(/^www\./, '')}${u.pathname.length > 1 ? u.pathname.slice(0, 40) : ''}`; } catch { return String(url).slice(0, 60); } };

/** Numbered facts and text blocks, as the model reads them and as the check below looks them up. */
function buildMaterial({ research, captured, maxFacts = 140, maxBlockChars = 11000 }) {
  const facts = research.verifiedFacts.slice(0, maxFacts).map((fact, index) => ({ id: `F${index + 1}`, original: fact.id, section: fact.section, text: fact.claim, source: fact.sourceUrl, corroborated: (fact.corroboratedBy || []).length > 0 }));
  const blocks = [];
  let used = 0;
  for (const page of captured?.pages || []) {
    for (const section of page.sections) {
      const text = [...section.paragraphs, ...section.bullets.map((bullet) => `- ${bullet}`)].join('\n').slice(0, 900);
      if (text.length < 40 || used + text.length > maxBlockChars) continue;
      used += text.length;
      blocks.push({ id: `B${blocks.length + 1}`, heading: section.heading, text, source: page.sourceUrl, page: page.pageName });
    }
    for (const table of page.tables || []) {
      const text = [table.header, ...table.rows.slice(0, 12)].map((row) => row.join(' | ')).join('\n').slice(0, 800);
      if (text.length < 40 || used + text.length > maxBlockChars) continue;
      used += text.length;
      blocks.push({ id: `B${blocks.length + 1}`, heading: table.caption || 'Table', text, source: page.sourceUrl, page: page.pageName });
    }
  }
  return { facts, blocks };
}

const materialText = ({ facts, blocks }) => `VERIFIED FACTS:\n${facts.map((fact) => `${fact.id} [${fact.section}${fact.corroborated ? ', confirmed by a second source' : ''}] ${fact.text} (${hostPath(fact.source)})`).join('\n') || '(none)'}\n\nTEXT BLOCKS:\n${blocks.map((block) => `${block.id} [${block.page} > ${block.heading || 'text'}] ${require('../../context/untrustedText').scrub(block.text).replace(/\n/g, ' / ')} (${hostPath(block.source)})`).join('\n') || '(none)'}`;

/** Does this sentence add a number or a person's name that the material it cites does not contain? */
function unsupported(sentence, corpusNumbers, corpusText) {
  const numbers = numbersIn(sentence).filter((value) => !/^\d$/.test(value));
  const missingNumber = numbers.find((value) => !corpusNumbers.has(value.replace(/[+%]/g, '')) && !corpusNumbers.has(value));
  if (missingNumber) return `the figure ${missingNumber} is not in the cited material`;
  for (const match of sentence.matchAll(NAME)) {
    const name = match[0].replace(/\s+/g, ' ').trim().toLowerCase().replace(/[.,]+$/, '');
    const core = name.replace(/^(dr|prof|mr|mrs|ms|shri|smt|sri)\.?\s+/, '');
    if (core.length >= 3 && !corpusText.includes(core)) return `the name "${match[0].trim()}" is not in the cited material`;
  }
  return '';
}

/**
 * The model's plan, checked against the material. Returns the plan that may be used and what was removed and why.
 * @param plan      parsed model output
 * @param material  { facts, blocks }
 */
function validatePlan(plan, material) {
  const byFact = new Map(material.facts.map((fact) => [fact.id, fact]));
  const byBlock = new Map(material.blocks.map((block) => [block.id, block]));
  const removed = [];
  const seenParagraphs = [];
  const pages = [];
  for (const page of Array.isArray(plan?.pages) ? plan.pages : []) {
    const sections = [];
    for (const raw of Array.isArray(page.sections) ? page.sections : []) {
      const facts = (Array.isArray(raw.factIds) ? raw.factIds : []).map((id) => byFact.get(String(id))).filter(Boolean);
      const blocks = (Array.isArray(raw.blockIds) ? raw.blockIds : []).map((id) => byBlock.get(String(id))).filter(Boolean);
      const heading = String(raw.heading || '').trim().slice(0, 140);
      if (!facts.length && !blocks.length) { removed.push({ page: page.name, heading, reason: 'it cites no researched material' }); continue; }
      const corpus = `${facts.map((fact) => fact.text).join(' ')} ${blocks.map((block) => `${block.heading} ${block.text}`).join(' ')}`;
      const corpusText = norm(corpus);
      const corpusNumbers = new Set(numbersIn(corpus).map((value) => value.replace(/[+%]/g, '')).concat(numbersIn(corpus)));
      const keep = (text) => {
        const kept = [];
        for (const sentence of sentencesOf(text)) {
          const problem = unsupported(sentence, corpusNumbers, corpusText);
          if (problem) { removed.push({ page: page.name, heading, sentence: sentence.slice(0, 160), reason: problem }); continue; }
          kept.push(sentence);
        }
        return kept.join(' ');
      };
      const paragraphs = (Array.isArray(raw.paragraphs) ? raw.paragraphs : []).map((paragraph) => keep(String(paragraph))).filter((paragraph) => paragraph.length >= 20)
        .filter((paragraph) => { if (seenParagraphs.some((other) => jaccard(other, paragraph) >= 0.8)) { removed.push({ page: page.name, heading, sentence: paragraph.slice(0, 100), reason: 'it repeats a paragraph that is already on the site' }); return false; } seenParagraphs.push(paragraph); return true; });
      const bullets = (Array.isArray(raw.bullets) ? raw.bullets : []).map((bullet) => keep(String(bullet))).filter((bullet) => bullet.length >= 8);
      if (!paragraphs.length && !bullets.length) { removed.push({ page: page.name, heading, reason: 'nothing in it is supported by the material it cites' }); continue; }
      const sources = [...new Set([...facts.map((fact) => fact.source), ...blocks.map((block) => block.source)])];
      sections.push({ heading, paragraphs, bullets, factIds: facts.map((fact) => fact.original || fact.id), blockIds: blocks.map((block) => block.id), basis: raw.basis === 'inferred' ? 'inferred' : 'verified', sources, verified: raw.basis !== 'inferred' && facts.length > 0 });
    }
    if (!sections.length) { removed.push({ page: page.name, reason: 'no section of the page is supported by research' }); continue; }
    pages.push({ name: String(page.name || '').slice(0, 60), route: String(page.route || '').slice(0, 60), purpose: String(page.purpose || '').slice(0, 200), sections, sources: [...new Set(sections.flatMap((section) => section.sources))] });
  }
  return { pages, removed, missing: (Array.isArray(plan?.missing) ? plan.missing : []).map((item) => String(item).slice(0, 200)).slice(0, 25), conflicts: (Array.isArray(plan?.conflicts) ? plan.conflicts : []).map((item) => String(item).slice(0, 300)).slice(0, 15) };
}

// Without a model nothing can decide which page a finding belongs on, so the findings are kept together by their own topic label under one
// page; the topics are whatever the research found (no fixed list of pages or sections).
function deterministicPlan(material) {
  const sections = new Map();
  for (const fact of material.facts) {
    const label = labelOf(fact.section);
    const section = sections.get(label) || { heading: label, paragraphs: [], bullets: [], factIds: [], blockIds: [], basis: 'verified' };
    section.bullets.push(fact.text); section.factIds.push(fact.id);
    sections.set(label, section);
  }
  return { pages: sections.size ? [{ name: 'Overview', route: '/', purpose: '', sections: [...sections.values()] }] : [], missing: [], conflicts: [] };
}

/**
 * @param input { research, captured, verification, ask(system, user) | null, organisation }
 * @returns {Promise<{ organization, officialWebsite, researchStatus, pages, missingInformation, conflicts, removed, source, stats }>}
 */
async function planContent({ research, captured, verification = null, ask = null }) {
  const material = buildMaterial({ research, captured });
  let plan = null;
  let source = 'rules';
  if (ask && (material.facts.length || material.blocks.length)) {
    try {
      const raw = await ask(SYSTEM, `ORGANISATION: ${research.organization.name}${research.organization.officialUrl ? ` (official website ${research.organization.officialUrl})` : ''}${research.organization.type ? `\nTYPE: ${research.organization.type}` : ''}${research.organization.location ? `\nPLACE: ${research.organization.location}` : ''}\n\n${materialText(material)}\n\nNOT FOUND BY THE RESEARCH:\n${research.missingInformation.slice(0, 15).map((item) => `- ${item}`).join('\n') || '(nothing noted)'}\n\nCONFLICTS FOUND BY THE CHECKS:\n${(verification?.conflicts || []).map((item) => `- ${item.message}`).join('\n') || '(none)'}`);
      plan = parse(raw);
      if (plan?.pages?.length) source = 'model';
      else plan = null;
    } catch (error) { if (/abort|cancel/i.test(error?.message || '')) throw error; plan = null; }
  }
  const checked = validatePlan(plan || deterministicPlan(material), material);
  const sources = [...new Set([...checked.pages.flatMap((page) => page.sources)])];
  return {
    organization: research.organization.name, officialWebsite: research.organization.officialUrl || '', researchStatus: research.diagnostics?.status || 'completed', generatedAt: new Date().toISOString(), source,
    pages: checked.pages, sources, missingInformation: [...new Set([...checked.missing, ...research.missingInformation])].slice(0, 30), conflicts: [...checked.conflicts, ...(verification?.conflicts || []).map((item) => item.message)].slice(0, 20), removed: checked.removed.slice(0, 40),
    stats: { facts: material.facts.length, blocks: material.blocks.length, pages: checked.pages.length, sections: checked.pages.reduce((sum, page) => sum + page.sections.length, 0), removed: checked.removed.length }
  };
}

/** The content plan as text for the generation prompt: the copy of each page with its sources, and the rules for using it. */
function contentBlock(plan, { maxChars = 16000 } = {}) {
  if (!plan?.pages?.length) return '';
  const lines = [`RESEARCHED WEBSITE CONTENT FOR ${plan.organization} (arranged from pages the browser really read; this is the copy of the website):`];
  let used = lines[0].length;
  for (const page of plan.pages) {
    const block = [`\n=== PAGE: ${page.name}${page.route ? ` (${page.route})` : ''}${page.purpose ? ` — ${page.purpose}` : ''}`];
    for (const section of page.sections) {
      block.push(`## ${section.heading}${section.basis === 'inferred' ? ' (connecting wording)' : ''}`);
      for (const paragraph of section.paragraphs) block.push(paragraph);
      for (const bullet of section.bullets) block.push(`- ${bullet}`);
    }
    block.push(`Sources of this page: ${page.sources.map(hostPath).join('; ')}`);
    const text = block.join('\n');
    if (used + text.length > maxChars) break;
    lines.push(text); used += text.length;
  }
  if (plan.missingInformation.length) lines.push(`\nNOT FOUND (write nothing specific about these; no placeholder statistics, names or dates): ${plan.missingInformation.slice(0, 10).join('; ')}`);
  if (plan.conflicts.length) lines.push(`\nSOURCES DISAGREE (state both or leave out): ${plan.conflicts.slice(0, 5).join(' | ')}`);
  lines.push('\nCONTENT RULES: build every page from the copy above (headings and wording may be adapted to the layout but the facts, names, dates and figures must stay exactly as given). Do not add facts, statistics, names, awards or accreditations that are not above. A page or section without researched content is left out or kept short and neutral, never padded with generic marketing text. Do not repeat a paragraph on two pages. At the bottom of each content page add a small "Sources" line linking the source pages listed for it.');
  return lines.join('\n');
}

/** A short brief for the page planner: which pages the researched material supports, and how much each can say. */
function contentBrief(plan) {
  if (!plan?.pages?.length) return '';
  return `RESEARCHED CONTENT IS ORGANISED INTO THESE PAGES (plan the sitemap from them; a page the material cannot fill is not planned): ${plan.pages.map((page) => `${page.name} [${page.sections.map((section) => section.heading).join('; ').slice(0, 220)}]`).join(' | ')}. NOT FOUND: ${plan.missingInformation.slice(0, 8).join('; ') || 'nothing notable'}.`;
}

/** The researched copy of the plan page that best matches a page name ("Programmes", "About us"), for a flow that writes one page at a time. */
function pageBlock(plan, pageName, { maxChars = 6000 } = {}) {
  if (!plan?.pages?.length) return '';
  const wanted = words(pageName);
  const scored = plan.pages.map((page) => ({ page, score: jaccard(page.name, pageName) + (norm(page.name) === norm(pageName) ? 1 : 0) + page.sections.filter((section) => [...words(section.heading)].some((word) => wanted.has(word))).length * 0.1 })).sort((a, b) => b.score - a.score);
  const chosen = scored[0].score > 0 ? [scored[0].page] : plan.pages.slice(0, 2);
  const lines = [`RESEARCHED COPY FOR THIS PAGE (from pages the browser really read; use these facts, names and figures exactly and add none):`];
  let used = lines[0].length;
  for (const page of chosen) {
    for (const section of page.sections) {
      const text = [`## ${section.heading}`, ...section.paragraphs, ...section.bullets.map((bullet) => `- ${bullet}`)].join('\n');
      if (used + text.length > maxChars) break;
      lines.push(text); used += text.length;
    }
    lines.push(`Sources: ${page.sources.map(hostPath).join('; ')}`);
  }
  return lines.length > 2 ? lines.join('\n') : '';
}

module.exports = { pageBlock, planContent, validatePlan, buildMaterial, deterministicPlan, contentBlock, contentBrief, SYSTEM };
