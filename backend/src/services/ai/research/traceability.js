/**
 * Research -> website traceability.
 *
 *   recordsByCategory   which typed records (the knowledge base) answer which category of the research plan (through the facts they came from)
 *   knowledgeBlock      the verified records as the writer receives them: grouped by plan category, required categories first, within a budget,
 *                       saying which records were left out for space (none silently)
 *   auditCoverage       after the website is written: which required categories and which records really appear in its visible wording,
 *                       and which were found by the research but not used
 *   coverageIssues      the same, as repair diagnostics for the validation loop (opt-in: RESEARCH_COVERAGE_REPAIR=true)
 *
 * Matching is deliberately literal (a person's name, a figure's number, a title's own words on the page): it measures what a visitor can read,
 * never what the writer says it did.
 */
const { relation } = require('./completeness');
const { stripHonorific } = require('./knowledgeBase');

const TEXT_FILE = /^src\/(?:pages|components|data)\/.+\.(?:jsx?|tsx?|json)$/i;
const norm = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'its', 'their', 'our', 'are', 'was', 'were', 'has', 'have', 'of', 'in', 'on', 'at', 'to', 'by', 'an', 'a', 'is']);
const keyWords = (value) => norm(value).split(' ').filter((word) => word.length > 2 && !STOP.has(word));

/** The plan categories with their verified facts and the records made from those facts. Records answering no category are listed apart. */
function recordsByCategory(research, knowledge) {
  const plan = research?.plan?.source === 'model' ? research.plan : null;
  const facts = research?.verifiedFacts || [];
  const records = knowledge?.records || [];
  const categoryOfFact = new Map();
  const groups = (plan?.categories || []).map((category) => ({ id: category.id, label: category.label, priority: category.priority, factIds: [], records: [] }));
  for (const fact of facts) {
    let best = null; let bestHow = 0;
    groups.forEach((group, index) => { const how = relation(fact, plan.categories[index]); if (how > bestHow) { best = group; bestHow = how; } });
    if (best && bestHow === 2) { best.factIds.push(fact.id); categoryOfFact.set(fact.id, best); }
  }
  const other = [];
  for (const record of records) {
    const group = (record.factIds || []).map((id) => categoryOfFact.get(id)).find(Boolean);
    if (group) group.records.push(record); else other.push(record);
  }
  return { planned: Boolean(plan), groups, other };
}

const fieldText = (record) => Object.entries(record.fields || {}).filter(([key, value]) => !['name', 'title', 'label'].includes(key) && ['string', 'number'].includes(typeof value) && String(value).length <= 160).slice(0, 5).map(([key, value]) => `${key}: ${value}`).join('; ');
const recordLine = (record) => `- ${record.title}${fieldText(record) ? ` (${fieldText(record)})` : ''}${record.status === 'conflict' ? ' [SOURCES DISAGREE: give both values or leave it out]' : ''} [source: ${record.sources?.[0] || 'unknown'}]`;

/**
 * @returns {{ block, included: [record ids], omitted: [{ id, title, category }] }}  block is '' when there are no records
 */
function knowledgeBlock(research, knowledge, { maxChars = 8000 } = {}) {
  if (!knowledge?.records?.length) return { block: '', included: [], omitted: [] };
  const { planned, groups, other } = recordsByCategory(research, knowledge);
  const sections = planned
    ? [...groups].sort((a, b) => (a.priority === 'required' ? 0 : 1) - (b.priority === 'required' ? 0 : 1)).filter((group) => group.records.length).map((group) => ({ title: `${group.label}${group.priority === 'required' ? ' (REQUIRED: the website must show these)' : ''}`, category: group.id, records: group.records }))
    : [];
  const rest = planned ? other : knowledge.records;
  const byType = {};
  for (const record of rest) (byType[record.type] = byType[record.type] || []).push(record);
  for (const [type, list] of Object.entries(byType)) sections.push({ title: type.replace(/_/g, ' ').toUpperCase(), category: type, records: list });
  const head = `VERIFIED RECORDS (typed from the research; every one is real and sourced). Show the REQUIRED ones on the pages they belong to, with their real names, titles and figures, word for word; never add a record that is not listed:`;
  const lines = [head];
  const included = [];
  const omitted = [];
  let used = head.length;
  for (const section of sections) {
    const header = `\n## ${section.title}`;
    if (used + header.length > maxChars) { section.records.forEach((record) => omitted.push({ id: record.id, title: record.title, category: section.category })); continue; }
    lines.push(header);
    used += header.length;
    // The items of one list (one verified finding: programmes, divisions ...) are written on one line, every item named, so a long list
    // costs one source and one line instead of one per item. An item with attributes of its own keeps its own line.
    const entries = [];
    const lists = new Map();
    for (const record of section.records) {
      const plain = record.listGroup && !fieldText(record) && record.status !== 'conflict';
      if (!plain) { entries.push({ records: [record] }); continue; }
      const key = `${record.listGroup}:${record.type}`;
      if (!lists.has(key)) { const entry = { records: [], list: true }; lists.set(key, entry); entries.push(entry); }
      lists.get(key).records.push(record);
    }
    for (const entry of entries) {
      const whole = entry.list && entry.records.length > 1
        ? `- ${entry.records.length} ${entry.records[0].type.replace(/_/g, ' ')} entries, one record each: ${entry.records.map((record) => record.title).join(' | ')} [source: ${entry.records[0].sources?.[0] || 'unknown'}]`
        : null;
      if (whole && used + whole.length + 1 <= maxChars) {
        lines.push(whole);
        used += whole.length + 1;
        entry.records.forEach((record) => included.push(record.id));
        continue;
      }
      for (const record of entry.records) {
        const line = recordLine(record);
        if (used + line.length + 1 > maxChars) { omitted.push({ id: record.id, title: record.title, category: section.category }); continue; }
        lines.push(line);
        used += line.length + 1;
        included.push(record.id);
      }
    }
  }
  if (omitted.length) lines.push(`\n(${omitted.length} further verified record(s) were left out for space; do not invent stand-ins for them. Left out from: ${[...new Set(omitted.map((item) => item.category))].slice(0, 6).join(', ')}.)`);
  return { block: included.length ? lines.join('\n') : '', included, omitted };
}

/**
 * What a visitor can read, short pieces included (a name on a card, a figure in a stat): JSX text, and string literals that are words
 * (data files hold the names and numbers). Class lists, paths, addresses, imports and code are left out.
 */
function wordingOf(source) {
  const out = [];
  const text = String(source);
  for (const match of text.matchAll(/>([^<>{}]+)</g)) if (/[\p{L}\p{N}]/u.test(match[1])) out.push(match[1]);
  for (const match of text.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n]){1,400})\1/g)) {
    const value = match[2];
    if (/^\s*$/.test(value) || /^[./#@~]/.test(value) || /^(?:https?:|mailto:|tel:|data:)/i.test(value) || /[{}=;<>]|\$\{/.test(value)) continue;
    const tokens = value.trim().split(/\s+/);
    // A class list: most tokens are utility classes (hyphens, colons, brackets) or the whole value is one lowercase identifier.
    const utility = tokens.filter((token) => /[-:[\]/]/.test(token) && !/^\d[\d,.-]*$/.test(token)).length / tokens.length;
    if (utility > 0.5 || (utility >= 0.5 && value === value.toLowerCase())) continue;
    if (tokens.length === 1 && /^[a-z][a-zA-Z0-9_]*$/.test(value) && !/^\d/.test(value)) continue;
    out.push(value);
  }
  return out;
}

/** The visible wording of the generated website, normalised for matching. */
function siteCorpus(files) {
  return ` ${norm((files || []).filter((file) => TEXT_FILE.test(file.path) && typeof file.content === 'string').map((file) => wordingOf(file.content).join(' ')).join(' '))} `;
}

const has = (corpus, word) => corpus.includes(` ${word} `);

/** Is this record on the website: a person by name, a figure by its number (and a word of its label), anything else by most of its title's words. */
function recordUsed(record, corpus) {
  const fields = record.fields || {};
  if (record.type === 'person' && fields.name) {
    const words = keyWords(stripHonorific(fields.name));
    return words.length > 0 && words.every((word) => has(corpus, word));
  }
  if (fields.value !== undefined && Number.isFinite(Number(fields.value))) {
    const value = Number(fields.value);
    const forms = new Set([String(value), value.toLocaleString('en-US'), value.toLocaleString('en-IN')].map(norm));
    const hasNumber = [...forms].some((form) => has(corpus, form));
    const label = keyWords(fields.label || record.title).filter((word) => !/^\d+$/.test(word));
    return hasNumber && (!label.length || label.some((word) => has(corpus, word)));
  }
  const words = keyWords(record.title).filter((word) => !/^\d+$/.test(word));
  if (!words.length) return false;
  const hits = words.filter((word) => has(corpus, word)).length;
  return hits / words.length >= (words.length <= 2 ? 1 : 0.6);
}

/**
 * @returns {{ planned, ok, categories: [{ id, label, priority, records, used, unused: [titles] }], foundNotUsed: [{ id, title, category }], requiredUnused, recordsUsed, recordsTotal }}
 */
function auditCoverage({ files, research, knowledge }) {
  const corpus = siteCorpus(files);
  const { planned, groups, other } = recordsByCategory(research, knowledge);
  const categories = groups.map((group) => {
    const used = group.records.filter((record) => recordUsed(record, corpus));
    return { id: group.id, label: group.label, priority: group.priority, records: group.records.length, used: used.length, unused: group.records.filter((record) => !used.includes(record)).map((record) => ({ id: record.id, title: record.title })) };
  });
  const otherUnused = other.filter((record) => !recordUsed(record, corpus)).map((record) => ({ id: record.id, title: record.title, category: record.type }));
  const foundNotUsed = [...categories.flatMap((row) => row.unused.map((item) => ({ ...item, category: row.id }))), ...otherUnused];
  // A required category with records of which none reaches the website is the clear failure; one with some shown is partly used.
  const requiredUnused = categories.filter((row) => row.priority === 'required' && row.records > 0 && row.used === 0).map((row) => row.label);
  const total = (knowledge?.records || []).length;
  return { planned, ok: !requiredUnused.length, categories, foundNotUsed: foundNotUsed.slice(0, 60), requiredUnused, recordsUsed: total - foundNotUsed.length, recordsTotal: total };
}

/** Repair diagnostics for the validation loop: one per required category whose records the website does not show. */
function coverageIssues(files, { research, knowledge, maxPerIssue = 8 } = {}) {
  const audit = auditCoverage({ files, research, knowledge });
  const { groups } = recordsByCategory(research, knowledge);
  const pages = (files || []).filter((file) => /^src\/pages\/.+\.jsx?$/i.test(file.path)).map((file) => file.path);
  return audit.categories.filter((row) => row.priority === 'required' && row.records > 0 && row.used === 0).map((row) => {
    const group = groups.find((item) => item.id === row.id);
    const words = keyWords(row.label);
    const page = pages.find((path) => words.some((word) => path.toLowerCase().includes(word.slice(0, 5)))) || pages.find((path) => /home|index/i.test(path)) || 'src/App.jsx';
    return {
      category: 'completeness', kind: 'research-coverage', path: page,
      message: `The research found verified ${row.label} for this organisation, but the website shows none of them. Add them where they belong (${page}), with exactly these names, titles and figures and nothing invented: ${group.records.slice(0, maxPerIssue).map((record) => `${record.title}${fieldText(record) ? ` (${fieldText(record)})` : ''}`).join('; ')}.`
    };
  });
}

/** For the logs. */
const describeAudit = (audit) => `${audit.recordsUsed}/${audit.recordsTotal} record(s) on the website; ${audit.categories.map((row) => `${row.id}=${row.used}/${row.records}${row.priority === 'required' ? '*' : ''}`).join(' ')}${audit.requiredUnused.length ? `; REQUIRED NOT SHOWN: ${audit.requiredUnused.join(', ')}` : ''}`;

module.exports = { wordingOf, recordsByCategory, knowledgeBlock, auditCoverage, coverageIssues, recordUsed, siteCorpus, describeAudit };
