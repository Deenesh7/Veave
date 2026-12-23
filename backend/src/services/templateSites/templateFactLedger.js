/**
 * The fact ledger of a page: every verified research record the page's section plan asks for, with what the page does with it.
 *
 *   VERIFIED      on the page with its own words and every figure it states
 *   EQUIVALENT    on the page in other words, or with a figure written another way (1,700 / 1700): the fact is there
 *   PARTIAL       part of it is there (its name without its figure, or only some of its words)
 *   CONTRADICTED  the page names it with a different figure (the research says 18.3 acres, the page says 60)
 *   MISSING       not on the page
 *   UNVERIFIED    the research itself did not verify it: it is never required, and never counted as verified
 *
 * "On the page" is decided by the content gate's own rule (contentGate.recordLost), so the gate, the self-healing and the repairs judge a
 * record the same way. The ledger is read-only: the research records are never changed.
 *
 * What it is for: a repair or a self-healing step that fixes one fact must not remove another one that was already there. regressions()
 * compares two ledgers and returns the facts a step lost; keepBlock() tells the repair which facts it must keep.
 */
const gate = require('./templateContentGate');

const STATUS = Object.freeze({ VERIFIED: 'VERIFIED', EQUIVALENT: 'EQUIVALENT', PARTIAL: 'PARTIAL', CONTRADICTED: 'CONTRADICTED', MISSING: 'MISSING', UNVERIFIED: 'UNVERIFIED' });
const SATISFIED = new Set([STATUS.VERIFIED, STATUS.EQUIVALENT]);
const VERIFIED_LEVELS = new Set(['corroborated', 'single-source', 'verified', 'official']);

const squash = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const digits = (value) => String(value).replace(/[^\d.]/g, '').replace(/^\.+|\.+$/g, '');
const sameNumber = (a, b) => a === b || (a !== '' && b !== '' && Number(a) === Number(b));
const isYear = (value) => /^(?:19|20)\d\d$/.test(value);

/** Every figure a record states (its numeric fields and the numbers of its name), years and codes left out. */
function numbersOf(record) {
  const f = record.fields || {};
  const out = [];
  for (const [key, value] of Object.entries(f)) {
    if (/year|date|pin|code|phone|zip|postal/i.test(key)) continue;
    if (typeof value === 'number' && Number.isFinite(value)) out.push(digits(value));
    else if (typeof value === 'string' && /^\s*[\d.,]+\s*\+?\s*$/.test(value)) out.push(digits(value));
  }
  if (typeof f.name === 'string') for (const m of f.name.match(/\d[\d,]*(?:\.\d+)?/g) || []) out.push(digits(m));
  return [...new Set(out.filter((value) => value && !isYear(value)))];
}

/** What a source line says, without its styling and links: class names ("tracking-[0.2em]", "md:text-6xl"), styles, URLs and paths carry
 * numbers that are not figures of the page. */
function textOf(line) {
  return String(line || '')
    .replace(/\b(?:className|class|style|src|href|source|sourceUrl|url|image|img)\s*[:=]\s*(?:\{\{[^}]*\}\}|\{`[^`]*`\}|"[^"]*"|'[^']*'|`[^`]*`)/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[\w-]*\[[^\]]*\][\w-]*/g, ' ')
    .replace(/\b[a-z]+(?:[:-][a-z0-9.]+)*-\d[\w.]*/gi, ' ');
}

/** The words that name a record (its name, or its title), without filler. */
function nameTokens(record) {
  const f = record.fields || {};
  const name = typeof f.name === 'string' && f.name && squash(f.name).split(' ').length <= 6 ? f.name : '';
  return squash(String(name || record.title || '').replace(/\([^)]*\)/g, ' ')).split(' ').filter((token) => token.length >= 3 && !/^\d/.test(token));
}

/** The status of one record on a page (see the header). `view` is contentGate.pageView(); `lines` the page's source lines. */
function statusOf(record, view, lines, researchNumbers = new Set()) {
  if (record.verification && !VERIFIED_LEVELS.has(String(record.verification))) return STATUS.UNVERIFIED;
  const numbers = numbersOf(record);
  const shownNumber = (value) => [...view.visibleNumbers].some((seen) => sameNumber(seen, value));
  const literal = (value) => view.visibleNumbers.has(value);
  const tokens = nameTokens(record);
  const said = (token) => view.visible.includes(token);
  const lost = gate.recordLost(record, view.visible, view.visibleNumbers);
  // Named on the page with a figure that is not the record's and that no verified record gives: a contradiction, not an omission. (A
  // figure another verified record gives is a disagreement inside the research, "45 lakh" on one official page and "60 lakh" on another:
  // the page used one of them, it did not contradict the research.)
  const contradicted = () => numbers.length > 0 && tokens.length > 0 && lines.filter((line) => tokens.every((token) => squash(line).includes(token))).some((line) => {
    const shown = (textOf(line).match(/\d[\d,]*(?:\.\d+)?/g) || []).map(digits).filter((value) => value && !isYear(value));
    return shown.length && !shown.some((value) => numbers.some((own) => sameNumber(value, own))) && shown.some((value) => ![...researchNumbers].some((known) => sameNumber(known, value)));
  });
  if (!lost) {
    // Shown by the gate's rule, but a figure of its own (a small one the gate does not demand, "18.3-acre ground") is not there: part of
    // it, or a contradiction when the page gives it another figure.
    if (numbers.length && !numbers.every(shownNumber)) return contradicted() ? STATUS.CONTRADICTED : STATUS.PARTIAL;
    return numbers.every(literal) && tokens.every(said) ? STATUS.VERIFIED : STATUS.EQUIVALENT;
  }
  if (contradicted()) return STATUS.CONTRADICTED;
  if (tokens.length && tokens.filter(said).length / tokens.length >= 0.5) return STATUS.PARTIAL;
  return STATUS.MISSING;
}

/** Where a record comes from and how far it can be relied on. Kept with the entry, never shown to a repair. */
function provenanceOf(record, page) {
  const sources = (record.sources || []).filter(Boolean);
  return {
    sourceUrl: sources[0] || '', sources: sources.slice(0, 4), sourceType: record.official ? 'official' : (record.tiers?.[0] || 'other'), retrievedAt: record.retrievedAt || '', asOf: record.asOf || '',
    confidence: require('../ai/research/evidence').confidenceOf(record),
    contradictions: (record.alternatives || record.superseded || []).slice(0, 4).map((item) => ({ value: item.value, unit: item.unit || '', asOf: item.asOf || '', sourceUrl: item.sources?.[0] || '' })),
    page: { name: page?.name || '', route: page?.route || '', baseRevision: page?.currentRevision ?? null }
  };
}

/** The ledger as it is stored with the job: every fact, its status on the page and its provenance. */
const recordOfLedger = (ledger) => (ledger?.entries || []).slice(0, 200).map(({ line, ...entry }) => entry);

/**
 * The ledger of a page draft: one entry per record of the section plan.
 * @param input { architecture, candidate, page, scope, baseline }
 * @returns { entries: [{ id, title, section, layout, status }], byId: Map, counts }
 */
function ledgerOf({ architecture, candidate, page, scope = null, baseline = [] }) {
  const entries = [];
  if (!architecture?.sections?.length) return { entries, byId: new Map(), counts: {} };
  const view = gate.pageView({ candidate, page, scope, baseline });
  const researchNumbers = new Set(architecture.sections.flatMap((spec) => (spec.records || []).flatMap((record) => [...numbersOf(record), ...(`${record.summary || ''} ${record.quote || ''}`.match(/\d[\d,]*(?:\.\d+)?/g) || []).map(digits)])));
  const lines = (candidate || []).filter((file) => file.path === page.componentPath || scope?.owned?.has?.(file.path)).flatMap((file) => String(file.content || '').split('\n'));
  for (const spec of architecture.sections) {
    for (const record of spec.records || []) {
      const status = statusOf(record, view, lines, researchNumbers);
      // Where a fact the page shows stands in the code (quoted to a repair that removed it, so it can be put back as it was).
      const tokens = nameTokens(record);
      const numbers = numbersOf(record);
      const line = SATISFIED.has(status) ? (lines.find((text) => tokens.length && tokens.every((token) => squash(text).includes(token)) && (!numbers.length || numbers.some((value) => text.includes(value)))) || lines.find((text) => tokens.length && tokens.every((token) => squash(text).includes(token))) || '').trim() : '';
      entries.push({ id: record.id, title: String(record.title || '').slice(0, 160), section: spec.title, layout: spec.layout, status, line: line.slice(0, 240), ...provenanceOf(record, page) });
    }
  }
  const counts = {};
  for (const entry of entries) counts[entry.status] = (counts[entry.status] || 0) + 1;
  return { entries, byId: new Map(entries.map((entry) => [entry.id, entry])), counts };
}

/** The facts a step lost: satisfied before it (VERIFIED / EQUIVALENT), not satisfied after it. */
function regressions(before, after) {
  if (!before?.entries?.length || !after?.byId) return [];
  return before.entries.filter((entry) => SATISFIED.has(entry.status) && after.byId.has(entry.id) && !SATISFIED.has(after.byId.get(entry.id).status))
    .map((entry) => ({ ...entry, was: entry.status, now: after.byId.get(entry.id).status }));
}

/** The facts the page already has, as an instruction for a repair (only the sections named, when given). */
function keepBlock(ledger, sections = null, limit = 60) {
  const wanted = sections ? new Set(sections) : null;
  const kept = (ledger?.entries || []).filter((entry) => SATISFIED.has(entry.status) && (!wanted || wanted.has(entry.section)));
  if (!kept.length) return '';
  return `ALREADY ON THE PAGE (verified facts the page shows correctly: keep every one of them, with its figure, in its section. Do not remove, replace, shorten or merge any of them while fixing the problems; a missing fact is ADDED next to them, never put in the place of one):\n${kept.slice(0, limit).map((entry) => `- [${entry.id}] ${entry.section}: ${entry.title.slice(0, 110)}`).join('\n')}${kept.length > limit ? `\n- and ${kept.length - limit} more` : ''}`;
}

const satisfied = (entry) => SATISFIED.has(entry?.status);
const describeCounts = (ledger) => Object.entries(ledger?.counts || {}).map(([status, count]) => `${status} ${count}`).join(', ');

module.exports = { recordOfLedger, STATUS, ledgerOf, statusOf, regressions, keepBlock, numbersOf, satisfied, describeCounts };
