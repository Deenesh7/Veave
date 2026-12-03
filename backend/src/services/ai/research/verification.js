/**
 * Research verification: consistency of what was collected, checked by rules (not by asking a model whether it believes itself).
 *
 *   identity    do the official pages belong to the organisation (its name in their titles, its place on its site)?
 *   dates       are the years in the findings possible ("founded in 2031", a year before 1000)?
 *   conflicts   do two findings about the same thing give different numbers or years (founded 1962 / founded 1980)?
 *   duplicates  findings that say the same thing from different pages are merged and counted as corroboration
 *   sources     which findings come from the organisation's own site and which from a third party
 */
const { classifyHost, hostOf } = require('./browser/search');

const YEAR = /\b(1[0-9]{3}|20[0-9]{2})\b/g;
const WORDS = (value) => String(value || '').toLowerCase().match(/[a-z]{4,}/g) || [];
const FOUNDING = /\b(founded|established|established in|set up|inaugurated|commenced|started|began|since|incorporated)\b/i;

function numbersIn(text) {
  return [...String(text).matchAll(/\b\d[\d,]*(?:\.\d+)?\s?(?:%|\+)?/g)].map((match) => match[0].replace(/[\s,]/g, '')).filter((value) => value.length >= 2);
}

/**
 * @param input { findings: [{ id, section, claim, status, sourceUrl, sourceHost }], organisation, orgTokens, pages (captured), now }
 * @returns {{ ok, identity, dateIssues, conflicts, duplicates, bySourceKind, summary }}
 */
function verifyResearch({ findings = [], organisation = '', orgTokens = [], pages = [], now = new Date() }) {
  const year = now.getFullYear();
  const verified = findings.filter((finding) => finding.status === 'verified');

  // Identity: the pages of the organisation's own site name it.
  const own = pages.filter((page) => page.tier === 'official');
  const named = own.filter((page) => orgTokens.some((token) => `${page.pageName} ${page.description} ${page.sections.map((section) => `${section.heading} ${section.paragraphs.join(' ')}`).join(' ')}`.toLowerCase().includes(token.toLowerCase())));
  const identity = { ok: own.length > 0 && named.length / own.length >= 0.5, officialPages: own.length, namingTheOrganisation: named.length, hosts: [...new Set(own.map((page) => page.host))], reasons: [] };
  if (!own.length) identity.reasons.push('no page of a site named after the organisation was read');
  else if (!identity.ok) identity.reasons.push(`only ${named.length} of ${own.length} official pages mention ${organisation}`);

  // Dates: possible years.
  const dateIssues = [];
  for (const finding of verified) {
    for (const match of finding.claim.matchAll(YEAR)) {
      const value = Number(match[1]);
      if (value > year + 1) dateIssues.push({ id: finding.id, claim: finding.claim, problem: `the year ${value} is in the future` });
      else if (FOUNDING.test(finding.claim) && value < 1000) dateIssues.push({ id: finding.id, claim: finding.claim, problem: `the year ${value} is not plausible` });
    }
  }

  // Conflicts: the same subject with different founding years, or the same kind of statement with different numbers.
  const conflicts = [];
  const founding = verified.map((finding) => ({ finding, years: FOUNDING.test(finding.claim) ? [...finding.claim.matchAll(YEAR)].map((match) => Number(match[1])) : [] })).filter((item) => item.years.length);
  for (let i = 0; i < founding.length; i += 1) {
    for (let j = i + 1; j < founding.length; j += 1) {
      const a = founding[i]; const b = founding[j];
      const shared = WORDS(a.finding.claim).filter((word) => WORDS(b.finding.claim).includes(word));
      if (shared.length >= 3 && !a.years.some((value) => b.years.includes(value))) conflicts.push({ kind: 'founding-year', a: { id: a.finding.id, source: a.finding.sourceUrl, years: a.years }, b: { id: b.finding.id, source: b.finding.sourceUrl, years: b.years }, message: `Sources disagree about the year: ${a.years.join('/')} (${a.finding.sourceHost}) and ${b.years.join('/')} (${b.finding.sourceHost}).` });
    }
  }
  for (let i = 0; i < verified.length; i += 1) {
    for (let j = i + 1; j < verified.length; j += 1) {
      const a = verified[i]; const b = verified[j];
      if (a.sourceHost === b.sourceHost && a.sourceUrl === b.sourceUrl) continue;
      const wa = new Set(WORDS(a.claim)); const wb = WORDS(b.claim);
      const shared = wb.filter((word) => wa.has(word));
      if (shared.length / Math.max(wa.size, wb.length) < 0.6) continue;
      const na = numbersIn(a.claim); const nb = numbersIn(b.claim);
      if (na.length && nb.length && !na.some((value) => nb.includes(value)) && !conflicts.some((item) => item.a.id === a.id && item.b.id === b.id)) conflicts.push({ kind: 'figure', a: { id: a.id, source: a.sourceUrl, figures: na }, b: { id: b.id, source: b.sourceUrl, figures: nb }, message: `Two sources give different figures for the same statement: ${na.join(', ')} (${a.sourceHost}) and ${nb.join(', ')} (${b.sourceHost}).` });
    }
  }

  // Duplicates: the same statement from different pages (kept once; the other source counts as corroboration).
  const duplicates = [];
  for (let i = 0; i < verified.length; i += 1) {
    for (let j = i + 1; j < verified.length; j += 1) {
      const wa = new Set(WORDS(verified[i].claim)); const wb = WORDS(verified[j].claim);
      if (wa.size >= 4 && wb.filter((word) => wa.has(word)).length / Math.max(wa.size, wb.length) >= 0.85 && verified[i].sourceUrl !== verified[j].sourceUrl) duplicates.push([verified[i].id, verified[j].id]);
    }
  }

  const bySourceKind = { official: 0, thirdParty: 0 };
  for (const finding of verified) { if (classifyHost(finding.sourceHost, orgTokens) === 'official') bySourceKind.official += 1; else bySourceKind.thirdParty += 1; }
  const ok = identity.ok && !dateIssues.length && !conflicts.length;
  return { ok, identity, dateIssues, conflicts, duplicates, bySourceKind, summary: `${verified.length} verified finding(s): ${bySourceKind.official} from the organisation's own site, ${bySourceKind.thirdParty} from other sources; ${conflicts.length} conflict(s), ${dateIssues.length} date problem(s), ${duplicates.length} repeated statement(s); identity ${identity.ok ? 'confirmed' : `not confirmed (${identity.reasons.join('; ')})`}` };
}

module.exports = { verifyResearch, numbersIn };
