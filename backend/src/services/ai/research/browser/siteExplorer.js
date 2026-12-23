/**
 * Site explorer: the part of the research that does not depend on the model deciding to keep browsing.
 *
 * When the research agent stops early (it read one page, recorded nothing), this pass makes the research real:
 *   1. finds the organisation's official website through searches (several queries, results opened, not just listed)
 *   2. opens the official pages that matter, following the site's own menu (about, history, programmes, departments, facilities, people, news...)
 *   3. reads each page and records findings: the model proposes statements WITH the exact words of the page, and every one is verified
 *      against the page text by the findings book (a statement whose quote is not on the page is kept as unverified, never as fact)
 * Everything is bounded by the session's budgets, polite per host, and respects robots.txt like any other page read.
 */
const { searchWeb, classifyHost, hostOf } = require('./search');
const { FACT_SECTIONS } = require('./researchObject');
const { normalize } = require('./session');

const TOPICS = [
  { id: 'about', pattern: /\b(about|overview|who we are|introduction|profile)\b/i }, { id: 'history', pattern: /\b(history|heritage|founder|legacy|milestones)\b/i },
  { id: 'vision_mission', pattern: /\b(vision|mission|values|objectives|philosophy)\b/i }, { id: 'programs', pattern: /\b(programs?|programmes?|courses?|academics?|admission|services|offerings|products|solutions)\b/i },
  { id: 'departments', pattern: /\b(departments?|faculties|schools|divisions|specialit\w*|centres?|centers?)\b/i }, { id: 'infrastructure', pattern: /\b(infrastructure|facilit\w*|campus|hospital|laborator\w*|library|hostel|amenit\w*)\b/i },
  { id: 'leadership', pattern: /\b(leadership|management|governance|board|team|faculty|people|chancellor|director|dean|principal)\b/i }, { id: 'achievements', pattern: /\b(achievements?|awards?|rankings?|accredit\w*|recognition|naac|nirf|nmc)\b/i },
  { id: 'research', pattern: /\b(research|publications?|innovation)\b/i }, { id: 'events', pattern: /\b(events?|news|media|activities|campus life)\b/i }
];

const EXTRACT_SYSTEM = `You read ONE web page of an organisation's website and list the facts a new website about the organisation needs. Answer JSON only:
{"findings":[{"section":"about|history|vision_mission|programs|departments|leadership|achievements|accreditation|infrastructure|research|events|admissions|contact|other","claim":"one self-contained statement","quote":"the exact words from the page that prove it"}]}
Rules: use ONLY what the page text says; copy the quote exactly (a sentence or phrase from the text, at least 40 characters); never add a number, name, date or rule that is not in the quote; skip navigation, menus and boilerplate; at most 12 findings, the most important first. If the page has no useful facts, answer {"findings":[]}. ${require('../../../context/untrustedText').READER_RULE}`;

const parse = (text) => { try { return JSON.parse((String(text).match(/\{[\s\S]*\}/) || ['{}'])[0]); } catch { return {}; } };

/** The findings of one page, proposed by the model and verified by the findings book. Returns { proposed, verified, unverified }. */
async function extractFindings({ ask, page, book, organisation }) {
  const text = String(page.text || '').slice(0, 9000);
  if (!ask || text.length < 200) return { proposed: 0, verified: 0, unverified: 0 };
  const raw = await ask(EXTRACT_SYSTEM, `ORGANISATION: ${organisation}\nPAGE: ${page.finalUrl || page.url}\nTITLE: ${page.title}\n\nTEXT:\n${text}`);
  const list = Array.isArray(parse(raw).findings) ? parse(raw).findings.slice(0, 12) : [];
  let verified = 0; let unverified = 0;
  for (const item of list) {
    const added = book.add({ section: FACT_SECTIONS.includes(item.section) ? item.section : 'other', claim: item.claim, sourceUrl: page.finalUrl || page.url, quote: item.quote });
    if (added.ok && !added.duplicate) { if (added.status === 'verified') verified += 1; else unverified += 1; }
  }
  return { proposed: list.length, verified, unverified };
}

/** The official website's pages worth reading, ranked by how well their menu text and address match what a website about an organisation needs. */
function rankLinks(session, orgTokens, officialHost = '') {
  const seen = new Set();
  const ranked = [];
  for (const page of new Set(session.pages.values())) {
    const tier = classifyHost(hostOf(page.finalUrl || page.url), orgTokens);
    if (tier !== 'official' && !(officialHost && hostOf(page.finalUrl || page.url) === officialHost)) continue;
    for (const link of page.links || []) {
      const key = normalize(link.url);
      if (seen.has(key) || session.getPage(link.url) || hostOf(link.url) !== hostOf(page.finalUrl || page.url)) continue;
      if (/\.(pdf|docx?|xlsx?|zip|jpe?g|png|webp)(\?|$)/i.test(link.url) || /\/(login|signin|register|cart|wp-admin)\b/i.test(link.url)) continue;
      const text = `${link.text} ${(() => { try { return decodeURIComponent(new URL(link.url).pathname).replace(/[-_/.]+/g, ' '); } catch { return ''; } })()}`;
      const matches = TOPICS.filter((topic) => topic.pattern.test(text)).map((topic) => topic.id);
      if (!matches.length && !link.nav) continue;
      seen.add(key);
      ranked.push({ url: link.url, text: link.text, topics: matches, score: matches.length * 3 + (link.nav ? 2 : 0) });
    }
  }
  // Different topics first (one page per kind of information), then the best of the rest.
  const byTopic = new Map();
  const picked = [];
  for (const item of ranked.sort((a, b) => b.score - a.score)) {
    const fresh = item.topics.find((topic) => !byTopic.has(topic));
    if (fresh || !item.topics.length) { picked.push(item); item.topics.forEach((topic) => byTopic.set(topic, true)); }
  }
  return [...picked, ...ranked.filter((item) => !picked.includes(item))];
}

/**
 * @param input { session, book, organisation, orgTokens, location, ask, onEvent, env, minPages, minFindings }
 * @returns {{ searches, opened: [{url, ok}], extracted: [{url, proposed, verified, unverified}], official }}
 */
async function exploreOfficialSite({ session, book, organisation, orgTokens, location = '', officialUrl = '', ask, onEvent = () => {}, env = process.env, minPages = 4, minFindings = 4 }) {
  const maxExplore = Number.parseInt(env.RESEARCH_EXPLORE_PAGES, 10) || 6;
  const report = { searches: [], opened: [], extracted: [], official: null };
  const officialHost = officialUrl ? hostOf(officialUrl) : '';
  // The organisation's OWN site: a host named after it, the address the request gave, or a government / academic site that is named after it
  // (a district directory that merely lists the organisation is not its website).
  const officialTier = (url) => classifyHost(hostOf(url), orgTokens) === 'official' || Boolean(officialHost && hostOf(url) === officialHost);
  const guard = async (work) => { try { return await work(); } catch (error) { if (session.signal?.aborted) throw error; return null; } };
  // Unused budget is made available: the agent may have stopped with most of it left.
  session.limits.totalTimeoutMs = Math.max(session.limits.totalTimeoutMs, (Date.now() - session.startedAt) + 150000);
  session.limits.maxPages = Math.max(session.limits.maxPages, session.counters.pages + maxExplore + 1);
  session.limits.maxSearches = Math.max(session.limits.maxSearches, session.counters.searches + 4);

  // 1. The official website, found by searching (several queries; the results are opened, not just listed).
  // An official page that leads nowhere (a single-page app, a patient portal, a landing page) is not the website: its menu is empty, so the search goes on.
  const visitedHosts = () => new Set([...session.pages.values()].map((page) => hostOf(page.finalUrl || page.url)));
  const hasOfficial = [...session.pages.values()].some((page) => officialTier(page.finalUrl || page.url));
  const needSite = !hasOfficial || rankLinks(session, orgTokens, officialHost).length === 0;
  if (needSite) {
    for (const query of [`${organisation} official website`, `${organisation} ${location} about history vision mission`.trim()]) {
      if (session.counters.searches >= session.limits.maxSearches || session.timeLeftMs <= 0) break;
      session.counters.searches += 1;
      onEvent({ type: 'searching', query });
      const found = await guard(() => searchWeb(session, query, { orgTokens }));
      if (!found) continue;
      session.searches.push({ query: found.query, engine: found.engine, results: found.results });
      onEvent({ type: 'searched', query, results: found.results.length });
      report.searches.push({ query, engine: found.engine, results: found.results.length });
      // The site's own front page is preferred over a deep page or a portal of it.
      // The engine's own order decides, with the result that mentions the organisation's place (its name or a word of the query) ahead of one that does not.
      const placeWords = `${organisation} ${location}`.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 4 && !orgTokens.includes(word));
      const mentionsPlace = (result) => placeWords.some((word) => `${result.title} ${result.snippet} ${result.url}`.toLowerCase().includes(word)) ? 0 : 1;
      const candidates = found.results.filter((result) => officialTier(result.url) && !visitedHosts().has(hostOf(result.url))).sort((a, b) => mentionsPlace(a) - mentionsPlace(b) || a.rank - b.rank);
      for (const best of candidates.slice(0, 2)) {
        const page = await guard(() => session.openPage(best.url, { via: 'explorer' }));
        report.opened.push({ url: best.url, ok: Boolean(page) });
        if (page) { report.official = page.finalUrl || page.url; break; }
      }
      if (report.official && rankLinks(session, orgTokens, officialHost).length) break;
    }
  } else report.official = [...session.pages.values()].map((page) => page.finalUrl || page.url).find(officialTier);

  // 2. The pages of the official site that matter, following its own menu.
  let guardRounds = 0;
  while (session.counters.pages < Math.max(minPages, 1) + maxExplore - 2 && guardRounds < maxExplore && session.timeLeftMs > 5000) {
    guardRounds += 1;
    const next = rankLinks(session, orgTokens, officialHost)[0];
    if (!next) break;
    const page = await guard(() => session.openPage(next.url, { via: 'explorer' }));
    report.opened.push({ url: next.url, ok: Boolean(page), topics: next.topics });
    if (opened(report) >= maxExplore) break;
  }

  // 3. Findings: every page that was read and has no findings yet is read for facts.
  const withFindings = new Set(book.items.map((item) => normalize(item.sourceUrl)));
  for (const page of new Set(session.pages.values())) {
    if (session.timeLeftMs <= 0 || report.extracted.length >= 8) break;
    if (withFindings.has(normalize(page.finalUrl || page.url)) || (page.text || '').length < 300) continue;
    if (!officialTier(page.finalUrl || page.url) && book.counts().verified >= minFindings) continue;
    const result = await guard(() => extractFindings({ ask, page, book, organisation }));
    if (result) { report.extracted.push({ url: page.finalUrl || page.url, ...result }); onEvent({ type: 'finding' }); }
  }
  return report;
}
const opened = (report) => report.opened.filter((item) => item.ok).length;

module.exports = { exploreOfficialSite, extractFindings, rankLinks, TOPICS };
