/**
 * FindingsBook + the structured research object.
 *
 * A fact enters the research only through `add`, which checks it against the page the agent really read: the source page must have
 * been opened in this job, and the quoted evidence must appear in that page's text. A fact whose quote cannot be found is kept as
 * UNVERIFIED (never presented as established). The final object lists verified facts, unverified facts and what was not found.
 */
const { classifyHost, hostOf } = require('./search');
const { listItemsOf } = require('../listItems');
const identity = require('../identity');

// Suggested topic labels. They are hints for the agent, not a schema: a finding may carry any short topic label the subject needs.
const FACT_SECTIONS = ['about', 'history', 'vision_mission', 'programs', 'departments', 'leadership', 'achievements', 'accreditation', 'infrastructure', 'research', 'events', 'admissions', 'contact', 'other'];
const SECTION_LABELS = { about: 'About', history: 'History', vision_mission: 'Vision and mission', programs: 'Courses, programmes and services', departments: 'Departments', leadership: 'Faculty and leadership', achievements: 'Achievements and awards', accreditation: 'Accreditation and recognition', infrastructure: 'Infrastructure and campus', research: 'Research', events: 'Events and activities', admissions: 'Admissions', contact: 'Contact', other: 'Other' };

/** A short lowercase topic label of the agent's own choosing ("menu", "case_results", "release_notes"); 'other' when it gave none. */
const topicSlug = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'other';
const labelOf = (key) => SECTION_LABELS[key] || String(key || 'other').replace(/_/g, ' ').replace(/^\w/, (letter) => letter.toUpperCase());
const squash = (value) => String(value || '').toLowerCase().replace(/[\u2018\u2019\u201C\u201D"'`´]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** Numbers on a page with their thousands separators removed ("5,500" and "5500" are the same figure). */
const figuresOf = (value) => new Set((String(value || '').match(/\d[\d,]*(?:\.\d+)?/g) || []).map((figure) => figure.replace(/,/g, '')));
const contentWords = (value) => squash(value).split(' ').filter((word) => word.length > 3);

function pageFigures(page) {
  const tables = (page.tables || []).map((table) => [table.header, ...table.rows].map((row) => row.join(' ')).join(' ')).join(' ');
  return figuresOf(`${page.title} ${page.description} ${page.text} ${tables} ${(page.structured || []).map((item) => JSON.stringify(item)).join(' ')}`);
}

function pageCorpus(page) {
  const tables = (page.tables || []).map((table) => [table.header, ...table.rows].map((row) => row.join(' ')).join(' ')).join(' ');
  const structured = (page.structured || []).map((item) => JSON.stringify(item)).join(' ');
  return squash(`${page.title} ${page.description} ${page.text} ${tables} ${structured} ${(page.contacts?.emails || []).join(' ')} ${(page.contacts?.phones || []).join(' ')}`);
}

/** "first part ... second part": each part must be on the page. Only a quote with an ellipsis has more than one part. */
function quotedParts(evidence) {
  const parts = String(evidence).split(/\.{3}|\u2026/).map(squash).filter((part) => part.length >= 8);
  return parts;
}

/** A quote with an ellipsis or a dropped word still counts when almost every three-word run of it is on the page; a paraphrase does not. */
function nearQuote(quoted, corpus) {
  const words = quoted.split(' ');
  if (words.length < 6) return false;
  let hit = 0;
  let total = 0;
  for (let i = 0; i + 2 < words.length; i += 1) { total += 1; if (corpus.includes(`${words[i]} ${words[i + 1]} ${words[i + 2]}`)) hit += 1; }
  return total >= 4 && hit / total >= 0.85;
}

// Entity types the agent is reminded of. Any other lowercase label is accepted: the types that exist are the ones the subject has.
const ENTITY_TYPES = ['person', 'metric', 'project', 'patent', 'publication', 'award', 'accreditation', 'ranking', 'funding', 'facility', 'collaboration', 'milestone', 'programme', 'news', 'contact', 'overview'];
const typeSlug = (value) => { const slug = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, ''); return /^[a-z][a-z0-9_]{1,30}$/.test(slug) ? slug : ''; };
/** The structured part of a finding the agent typed: a type of its own choosing, short scalar fields and relations to other things (anything else is dropped). */
function cleanEntity(entity) {
  const type = typeSlug(entity?.type);
  if (!type) return null;
  const fields = {};
  for (const [key, value] of Object.entries(entity.fields && typeof entity.fields === 'object' ? entity.fields : {}).slice(0, 20)) {
    if (!/^[a-zA-Z][\w]{0,30}$/.test(key)) continue;
    if (typeof value === 'number' && Number.isFinite(value)) fields[key] = value;
    else if (typeof value === 'string' && value.trim()) fields[key] = value.replace(/\s+/g, ' ').trim().slice(0, 300);
  }
  const relations = (Array.isArray(entity.relations) ? entity.relations : []).slice(0, 6).map((item) => ({ type: String(item?.type || '').replace(/\s+/g, ' ').trim().slice(0, 40), target: String(item?.target || '').replace(/\s+/g, ' ').trim().slice(0, 120) })).filter((item) => item.type && item.target);
  return { type, fields, ...(relations.length ? { relations } : {}) };
}

class FindingsBook {
  constructor(session) { this.session = session; this.items = []; this.corpusCache = new Map(); this.figureCache = new Map(); this.placeWords = []; this.target = null; this.orgTokens = []; }

  /**
   * The organisation the research is FOR (identity.targetOf). A fact from a page about another institution of the same family ("Saveetha
   * Engineering College" when researching Saveetha Medical College), or from such an institution's own website, is not verified.
   */
  setIdentity(name, { officialUrl = '', orgTokens = [] } = {}) {
    this.target = name ? identity.targetOf(name, { officialUrl }) : null;
    this.orgTokens = Array.isArray(orgTokens) ? orgTokens : [];
  }

  /** The kind of source a host is: the given official site first, then by its name (search.classifyHost). */
  sourceType(host) {
    if (this.target?.officialHost && (host === this.target.officialHost || host.endsWith(`.${this.target.officialHost}`))) return 'official';
    if (this.target && identity.hostConflicts(host, this.target)) return 'other';
    return classifyHost(host, this.orgTokens);
  }

  /** Why a fact from this page is about another institution, or ''. */
  otherInstitution(page, claim) {
    if (!this.target?.words?.length) return '';
    const host = hostOf(page.finalUrl || page.url);
    if (identity.hostConflicts(host, this.target)) return `the website ${host} belongs to another institution`;
    const inClaim = identity.otherInstitutionIn(claim, this.target);
    if (inClaim && !identity.sameInstitution(claim, this.target)) return `it is about ${inClaim}, not ${this.target.name}`;
    const inTitle = identity.otherInstitutionIn(page.title || '', this.target);
    // A page titled for another institution of the family: its facts are that institution's, unless the claim itself names the target.
    if (inTitle && !this.target.words.every((word) => String(claim).toLowerCase().includes(word) && identity.sameInstitution(claim, this.target))) return `the page is about ${inTitle}, not ${this.target.name}`;
    return '';
  }

  /** The words of the organisation's place (its city, its region): a page of a site that never mentions them is probably about another organisation. */
  setPlace(location, otherNames = []) {
    // The place's own words first, then those of its other names (a former or local name); any one of them on a page of the site is enough.
    const wordsOf = (value) => String(value || '').toLowerCase().replace(/\(.*?\)/g, ' ').split(/[^a-z0-9]+/).filter((word) => word.length >= 4 && !['india', 'tamil', 'nadu', 'state', 'district', 'campus', 'verify', 'exact', 'address', 'before', 'publishing', 'associated', 'university'].includes(word));
    const own = wordsOf(location).slice(0, 4);
    this.placeWords = own.length ? [...new Set([...own, ...(Array.isArray(otherNames) ? otherNames : []).flatMap(wordsOf)])].slice(0, 10) : [];
  }

  /** Does any page read from this host mention the place? (Checked per site, so a page that never names the city of an organisation that names it elsewhere is fine.) */
  mentionsPlace(host) {
    if (!this.placeWords.length) return true;
    for (const page of new Set(this.session.pages.values())) {
      if (hostOf(page.finalUrl || page.url) !== host) continue;
      const text = `${page.title} ${page.text} ${(page.structured || []).map((item) => item.address || '').join(' ')}`.toLowerCase();
      if (this.placeWords.some((word) => text.includes(word))) return true;
    }
    return false;
  }

  corpusOf(page) {
    if (!this.corpusCache.has(page)) this.corpusCache.set(page, pageCorpus(page));
    return this.corpusCache.get(page);
  }

  /** Returns { ok, status, id, reason }. A page that was never opened cannot be cited. */
  add({ section, claim, sourceUrl, quote, entity = null, subtopic = '' }) {
    const text = String(claim || '').replace(/\s+/g, ' ').trim();
    if (text.length < 8) return { ok: false, reason: 'the claim is too short to be a fact' };
    if (require('../../../context/untrustedText').suspicious(`${text} ${quote || ''}`)) { this.refused = (this.refused || 0) + 1; return { ok: false, reason: 'the page text talks to an AI system; it is not a fact about the organisation' }; }
    const page = this.session.getPage(sourceUrl);
    if (!page) return { ok: false, reason: 'source_url must be a page you opened in this research (open_page / navigate_to_page first)' };
    const sec = topicSlug(section);
    const norm = squash(text);
    const duplicate = this.items.find((item) => squash(item.claim) === norm);
    if (duplicate) return { ok: true, status: duplicate.status, id: duplicate.id, reason: 'already recorded', duplicate: true };
    const evidence = String(quote || '').replace(/\s+/g, ' ').trim();
    const corpus = this.corpusOf(page);
    const quoted = squash(evidence);
    let status = 'unverified';
    let reason = '';
    if (quoted.length < 12) reason = 'no usable evidence quote was given';
    else if (corpus.includes(quoted) || (quotedParts(evidence).length > 1 && quotedParts(evidence).every((part) => corpus.includes(part))) || nearQuote(quoted, corpus)) status = 'verified';
    else reason = 'the quoted evidence was not found in the page text';
    const otherInstitution = this.otherInstitution(page, text);
    if (otherInstitution) { status = 'unverified'; reason = `another institution: ${otherInstitution}`; }
    if (status === 'verified' && !this.mentionsPlace(hostOf(page.finalUrl || sourceUrl))) { status = 'unverified'; reason = `no page of ${hostOf(page.finalUrl || sourceUrl)} mentions ${this.placeWords.join(' / ')}: it may describe another organisation`; }
    if (status === 'verified') {
      // Numbers and years in the claim must be on the page too, or the claim says more than the evidence does.
      const figures = [...figuresOf(text)];
      const onPage = this.figureCache.get(page) || pageFigures(page);
      this.figureCache.set(page, onPage);
      const missing = figures.filter((figure) => !onPage.has(figure) && !(figure.length === 4 && /^(19|20)\d\d$/.test(figure) && corpus.includes(figure)));
      if (missing.length) { status = 'unverified'; reason = `the number(s) ${missing.slice(0, 3).join(', ')} are not on the cited page`; }
    }
    // A typed record may only state what the page states: its numbers are on the page, and a person's name is on the page.
    const typed = cleanEntity(entity);
    if (status === 'verified' && typed) {
      const onPage = this.figureCache.get(page) || pageFigures(page);
      const badNumber = Object.values(typed.fields).filter((value) => typeof value === 'number').find((value) => !onPage.has(String(value)));
      const person = typed.type === 'person' ? String(typed.fields.name || '') : '';
      const nameParts = squash(person).split(' ').filter((word) => word.length > 2);
      if (badNumber !== undefined) { status = 'unverified'; reason = `the value ${badNumber} is not on the cited page`; }
      else if (person && nameParts.length && !nameParts.every((word) => corpus.includes(word))) { status = 'unverified'; reason = `the name "${person}" is not on the cited page`; }
    }
    const item = {
      id: `F${this.items.length + 1}`, section: sec, claim: text.slice(0, 600), status, reason, sourceUrl: page.finalUrl || sourceUrl, sourceTitle: page.title,
      // Provenance: the kind of source (official site, government, reference, news, other ...) and whose site it is.
      sourceHost: hostOf(page.finalUrl || sourceUrl), tier: this.sourceType(hostOf(page.finalUrl || sourceUrl)), sourceOrganisation: this.target?.name && this.sourceType(hostOf(page.finalUrl || sourceUrl)) === 'official' ? this.target.name : '', quote: evidence.slice(0, 400), retrievedAt: page.fetchedAt, corroboratedBy: [], entity: cleanEntity(entity),
      // The plan subtopic the agent says this answers: a hint for completeness, which still checks the fact's own words and kind.
      ...(String(subtopic || '').trim() ? { subtopic: String(subtopic).replace(/\s+/g, ' ').trim().slice(0, 80) } : {})
    };
    // A verified claim that lists several things (programmes, divisions, facilities ...): the items the cited page itself shows, each kept.
    if (status === 'verified') {
      const list = listItemsOf(text, page, { quote: evidence });
      if (list.items.length) item.listItems = list.items;
      else if (list.navigation?.length) item.navigationList = true;
    }
    this.items.push(item);
    this.corroborate(item);
    return { ok: true, status, id: item.id, reason, ...(item.listItems ? { listItems: item.listItems.length } : {}) };
  }

  corroborate(item) {
    if (item.status !== 'verified') return;
    const mine = new Set(contentWords(item.claim));
    if (mine.size < 3) return;
    for (const other of this.items) {
      if (other === item || other.status !== 'verified' || other.sourceHost === item.sourceHost) continue;
      const theirs = contentWords(other.claim);
      const shared = theirs.filter((word) => mine.has(word)).length;
      if (shared / Math.max(mine.size, theirs.length) >= 0.6) {
        if (!item.corroboratedBy.includes(other.sourceUrl)) item.corroboratedBy.push(other.sourceUrl);
        if (!other.corroboratedBy.includes(item.sourceUrl)) other.corroboratedBy.push(item.sourceUrl);
      }
    }
  }

  counts() {
    return { verified: this.items.filter((item) => item.status === 'verified').length, unverified: this.items.filter((item) => item.status === 'unverified').length, bySection: this.items.reduce((acc, item) => { acc[item.section] = (acc[item.section] || 0) + (item.status === 'verified' ? 1 : 0); return acc; }, {}) };
  }
}

const hostRoot = (host) => String(host || '').replace(/^www\./, '');

/** Design signals read from the pages the agent visited (names, typical headings, colours of screenshots). */
function designSignals(session, palettes = []) {
  const home = [...session.pages.values()].find((page) => { try { return new URL(page.finalUrl || page.url).pathname.replace(/\/$/, '') === ''; } catch { return false; } });
  return {
    homepageHeadings: (home?.headings || []).slice(0, 12).map((heading) => heading.text),
    navigation: [...new Map((home?.links || []).filter((link) => link.nav && link.text).map((link) => [link.text.toLowerCase(), link.text])).values()].slice(0, 20),
    palettes: palettes.slice(0, 4),
    languages: [...new Set([...session.pages.values()].map((page) => page.lang).filter(Boolean))].slice(0, 3)
  };
}

/**
 * @param input { prompt, organization, summary, missing, findings: FindingsBook, images: ImageBook, session, orgTokens, palettes, stopReason, stats }
 * @returns the structured research object stored on the job and used to write the site.
 */
function buildResearchObject({ prompt, organization = {}, summary = '', missing = [], findings, images, session, orgTokens = [], palettes = [], stopReason = 'finished', stats = {}, topics = [], completeness = null }) {
  const verified = findings.items.filter((item) => item.status === 'verified');
  const unverified = findings.items.filter((item) => item.status === 'unverified');
  const pagesRead = [...new Set([...session.pages.values()])];
  // The sections are the topics the findings actually have (plus the topics the research planned, so an uncovered one is visible as empty).
  const sections = {};
  for (const section of [...new Set([...verified.map((item) => item.section), ...topics.map(topicSlug)])]) sections[section] = verified.filter((item) => item.section === section).map(({ id, claim, sourceUrl, quote, corroboratedBy }) => ({ id, claim, sourceUrl, quote, corroborated: corroboratedBy.length > 0 }));
  const structured = pagesRead.flatMap((page) => page.structured || []).find((item) => item.name) || null;
  const contactPage = pagesRead.map((page) => page.contacts).filter(Boolean);
  const contact = {
    emails: [...new Set(contactPage.flatMap((item) => item.emails))].slice(0, 6),
    phones: [...new Set(contactPage.flatMap((item) => item.phones))].slice(0, 6),
    address: structured?.address || ''
  };
  const sources = pagesRead.map((page) => ({ url: page.finalUrl || page.url, title: page.title, host: hostOf(page.finalUrl || page.url), tier: classifyHost(hostOf(page.finalUrl || page.url), orgTokens), retrievedAt: page.fetchedAt, robots: 'allowed' }));
  const officialHosts = [...new Set(sources.filter((source) => source.tier === 'official').map((source) => hostRoot(source.host)))];
  const selected = images.selected.map((item) => ({
    url: item.url, sourcePage: item.sourcePage, alt: item.alt || item.caption || item.title || '', caption: item.caption || '', width: item.width, height: item.height, format: item.format,
    section: item.section, relevance: item.relevance, relevanceEvidence: item.relevanceEvidence, license: item.license, tier: item.tier, sha256: item.sha256, usedFor: item.usedFor || item.section, note: item.note || ''
  }));
  const gaps = new Set((missing || []).map((item) => String(item).slice(0, 200)));
  // What was planned and found nothing is a gap; so is a picture request nothing answered. Nothing is invented for either.
  // With a completeness evaluation, its verdict per planned category says what is missing or only partly known (not a keyword guess).
  if (completeness?.planned) {
    for (const row of completeness.categories) {
      if (row.state === 'missing') gaps.add(`No verified information was found about "${row.label}".`);
      else if (row.state === 'partial' && row.subtopics) {
        if (row.open?.length) gaps.add(`Not found about "${row.label}": ${row.open.join(', ')} (no verified fact of the needed kind): do not fill it.`);
        if (row.unavailable?.length) gaps.add(`Not published by the sources read about "${row.label}" (looked for twice): ${row.unavailable.join(', ')}. Leave it out; never invent it.`);
      } else if (row.state === 'partial') gaps.add(`Only partial information was found about "${row.label}" (${row.verified} verified fact${row.verified === 1 ? '' : 's'}${row.unverified ? `, ${row.unverified} unverified` : ''}): do not fill the rest.`);
    }
  }
  for (const topic of completeness?.planned ? [] : topics) {
    const slug = topicSlug(topic);
    const words = String(topic).toLowerCase().match(/[a-z]{4,}/g) || [];
    const covered = (sections[slug] || []).length || verified.some((item) => words.some((word) => `${item.section} ${item.claim}`.toLowerCase().includes(word.slice(0, Math.max(4, word.length - 2)))));
    if (!covered) gaps.add(`No verified information was found about "${topic}".`);
  }
  if (!selected.length) gaps.add('No verified real images of the organisation were found; the site must not present stock or unrelated photographs as the organisation\'s own.');
  const name = organization.name || structured?.name || '';
  const fallbackSite = officialHosts.length ? sources.find((source) => hostRoot(source.host) === officialHosts[0])?.url : '';
  const originOf = (url) => { try { return `${new URL(url).origin}/`; } catch { return url || ''; } };
  const officialUrl = organization.officialUrl || (fallbackSite ? originOf(fallbackSite) : '') || '';
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    request: String(prompt || '').slice(0, 600),
    organization: { name, type: organization.type || structured?.type || '', officialUrl, officialHosts, location: organization.location || contact.address || '', description: structured?.description || '', foundingDate: structured?.foundingDate || '', logoImage: selected.find((image) => image.section === 'logo')?.url || '' },
    contact,
    summary: String(summary || '').slice(0, 1200),
    sections,
    sectionLabels: Object.fromEntries(Object.keys(sections).map((key) => [key, labelOf(key)])),
    topics: topics.slice(0, 20),
    ...(completeness ? { completeness } : {}),
    images: selected,
    rejectedImages: images.rejected.slice(0, 40),
    sources,
    verifiedFacts: verified.map(({ id, section, claim, sourceUrl, sourceHost, tier, sourceOrganisation, quote, retrievedAt, corroboratedBy, entity, listItems, navigationList, subtopic, origin }) => ({ id, section, claim, sourceUrl, sourceHost, sourceType: tier || 'other', ...(sourceOrganisation ? { sourceOrganisation } : {}), verification: 'verified', quote, retrievedAt, corroboratedBy, ...(entity ? { entity } : {}), ...(listItems ? { listItems } : {}), ...(navigationList ? { navigationList } : {}), ...(subtopic ? { subtopic } : {}), ...(origin ? { origin } : {}) })),
    unverifiedFacts: unverified.map(({ id, section, claim, sourceUrl, reason }) => ({ id, section, claim, sourceUrl, reason })),
    missingInformation: [...gaps].slice(0, 30),
    design: designSignals(session, palettes),
    diagnostics: {
      stopReason, searches: session.searches.map((search) => ({ query: search.query, engine: search.engine, results: search.results.length })), pagesRead: pagesRead.length,
      failedPages: session.failures.slice(0, 20), blockedPages: session.counters.blocked, imageInspections: session.counters.imageInspections, imagesSelected: selected.length,
      imagesRejected: images.rejected.length, ...stats
    }
  };
}

module.exports = { FindingsBook, buildResearchObject, FACT_SECTIONS, SECTION_LABELS, ENTITY_TYPES, squash, topicSlug, labelOf, typeSlug, cleanEntity };
