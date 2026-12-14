/**
 * Web and image search done the way a person does it: the research browser opens a search engine's public results page and reads it.
 * No search API and no API key is used. A CAPTCHA or "unusual traffic" page is reported and the next engine is tried; it is never solved.
 *
 * Search engines are opened as a visitor would open them (the request is the user's own research). robots.txt is enforced for every
 * website the research then reads.
 */
const { looksBlocked } = require('./safety');

const SOCIAL = /(^|\.)(facebook|instagram|twitter|x|linkedin|youtube|youtu|tiktok|pinterest|reddit|quora|whatsapp|telegram|threads)\.(com|be|me|org)$/i;
const STOCK = /(^|\.)(shutterstock|istockphoto|gettyimages|alamy|dreamstime|depositphotos|123rf|adobestock|stock\.adobe|freepik|vecteezy|pngtree|pngwing|clipartmax|hiclipart|unsplash|pexels|pixabay|stocksy|canstockphoto|bigstockphoto|vectorstock)\.(com|net|org|photos)$/i;
const AGGREGATOR = /(^|\.)(justdial|shiksha|collegedunia|careers360|collegedekho|indiamart|sulekha|yellowpages|mouthshut|glassdoor|ambitionbox|zaubacorp|tofler|crunchbase|yelp|tripadvisor|99acres|magicbricks|nobroker|medindia|practo|lybrate)\.(com|in|co\.in)$/i;
const REFERENCE = /(^|\.)(wikipedia|wikimedia|wikidata|britannica)\.org$|(^|\.)britannica\.com$/i;
const NEWS = /(^|\.)(thehindu|timesofindia\.indiatimes|indianexpress|hindustantimes|ndtv|bbc|reuters|nytimes|theguardian|economictimes\.indiatimes|livemint|deccanherald|newindianexpress)\.(com|co\.uk|org)$/i;

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };

const ADULT = /porn|xxx|xvideo|xhamster|hentai|nsfw|erotic|escort|\bsex(?:y|vid|cam|tube)?\b|redtube|onlyfans|camgirl/i;
const QUERY_STOP = new Set(['official', 'website', 'site', 'about', 'page', 'home', 'with', 'from', 'that', 'this', 'what', 'where', 'the', 'and', 'for', 'near', 'best', 'top', 'list', 'latest', 'news', 'details', 'information']);
const termsOf = (value) => String(value || '').toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 3 && !QUERY_STOP.has(word));

/**
 * Search engines sometimes answer an automated, cold session with junk (unrelated or adult results). A result is kept only when it is
 * safe and mentions the organisation (or, with no organisation words, a word of the query) in its title, snippet or address.
 */
function relevantResults(results, { query, orgTokens = [], includeQueryTerms = false }) {
  const tokens = includeQueryTerms
    ? [...new Set([...orgTokens, ...termsOf(query)])]
    : (orgTokens.length ? orgTokens : termsOf(query));
  const wanted = tokens.map((token) => token.toLowerCase());
  return results.filter((item) => {
    const text = `${item.title} ${item.snippet} ${item.url}`.toLowerCase();
    if (ADULT.test(text) || ADULT.test(item.host)) return false;
    return wanted.length ? wanted.some((token) => text.includes(token)) : true;
  });
}

/** Which kind of site an address belongs to. `tokens` are the distinctive words of the organisation's name. */
function classifyHost(host, tokens = []) {
  const h = String(host || '').toLowerCase().replace(/^www\./, '');
  if (!h) return 'unknown';
  if (SOCIAL.test(h)) return 'social';
  if (STOCK.test(h)) return 'stock';
  if (AGGREGATOR.test(h)) return 'aggregator';
  if (REFERENCE.test(h)) return 'reference';
  if (/(^|\.)(gov|nic|mil)(\.[a-z]{2})?$|\.gov\.[a-z]{2}$|\.nic\.in$/.test(h)) return 'government';
  const compact = h.replace(/[^a-z0-9]/g, '');
  if (tokens.some((token) => token.length >= 4 && compact.includes(token.replace(/[^a-z0-9]/g, '').toLowerCase()))) return 'official';
  if (NEWS.test(h)) return 'news';
  if (/\.(edu|ac)(\.[a-z]{2})?$/.test(h)) return 'academic';
  return 'other';
}

function decodeDuckDuckGoUrl(href) {
  try {
    const url = new URL(href, 'https://duckduckgo.com');
    const target = url.searchParams.get('uddg');
    return target ? decodeURIComponent(target) : (url.hostname.endsWith('duckduckgo.com') ? '' : url.href);
  } catch { return ''; }
}

function decodeBingUrl(href) {
  try {
    const url = new URL(href, 'https://www.bing.com');
    if (!/bing\.com$/.test(url.hostname)) return url.href;
    const encoded = url.searchParams.get('u');
    if (encoded && /^a1/.test(encoded)) {
      const decoded = Buffer.from(encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      if (/^https?:\/\//i.test(decoded)) return decoded;
    }
    return '';
  } catch { return ''; }
}

const ENGINES = {
  duckduckgo: {
    home: 'https://duckduckgo.com/',
    url: (query) => `https://html.duckduckgo.com/html/?${new URLSearchParams({ q: query, kl: 'wt-wt', kp: '1' })}`,
    read: () => [...document.querySelectorAll('.result, .web-result')].map((node) => {
      const a = node.querySelector('a.result__a, h2 a');
      return a ? { href: a.getAttribute('href') || '', title: (a.innerText || '').trim(), snippet: (node.querySelector('.result__snippet, .result__body')?.innerText || '').trim() } : null;
    }).filter(Boolean),
    decode: decodeDuckDuckGoUrl
  },
  bing: {
    home: 'https://www.bing.com/',
    url: (query) => `https://www.bing.com/search?${new URLSearchParams({ q: query, setlang: 'en', adlt: 'strict' })}`,
    read: () => [...document.querySelectorAll('li.b_algo')].map((node) => {
      const a = node.querySelector('h2 a');
      return a ? { href: a.getAttribute('href') || '', title: (a.innerText || '').trim(), snippet: (node.querySelector('.b_caption p, p')?.innerText || '').trim() } : null;
    }).filter(Boolean),
    decode: decodeBingUrl
  },
  brave: {
    home: 'https://search.brave.com/',
    url: (query) => `https://search.brave.com/search?${new URLSearchParams({ q: query, source: 'web', safesearch: 'strict' })}`,
    read: () => [...document.querySelectorAll('#results .snippet[data-type="web"], .snippet')].map((node) => {
      const a = node.querySelector('a[href^="http"]');
      return a ? { href: a.getAttribute('href') || '', title: (node.querySelector('.title, .snippet-title')?.innerText || a.innerText || '').trim(), snippet: (node.querySelector('.snippet-description, .content')?.innerText || '').trim() } : null;
    }).filter(Boolean),
    decode: (href) => (/^https?:\/\//i.test(href) && !/brave\.com/.test(href) ? href : '')
  }
};

function engineOrder(env = process.env) {
  const wanted = String(env.RESEARCH_SEARCH_ENGINES || 'duckduckgo,bing,brave').split(',').map((item) => item.trim().toLowerCase()).filter((item) => ENGINES[item]);
  return wanted.length ? wanted : ['duckduckgo', 'bing', 'brave'];
}

/**
 * Search the web with the browser. Returns { engine, results: [{ rank, title, url, host, tier, snippet }], tried: [{ engine, outcome }] }.
 * Throws only when every engine failed or showed a CAPTCHA.
 */
/**
 * The query as a person types it into the engine. A `site:host` operator is not sent (the public results pages answer it with nothing or with
 * junk, which is what ended whole researches with zero pages): the host becomes an ordinary word and the results are narrowed to that host.
 */
function normalizeQuery(query) {
  const sites = [...String(query || '').matchAll(/\bsite:([a-z0-9.-]+\.[a-z]{2,}(?:\/\S*)?)/gi)].map((match) => match[1].replace(/\/.*$/, '').toLowerCase().replace(/^www\./, ''));
  const text = String(query || '').replace(/\bsite:\S+/gi, ' ').replace(/["“”]/g, ' ').replace(/\s+/g, ' ').trim();
  return { text: [text, ...sites.map((host) => host.replace(/\.(com|in|org|edu|net|co|ac|gov)\b/g, ' ').trim())].join(' ').replace(/\s+/g, ' ').trim(), sites };
}

/** Deduplicate, classify, relevance-filter, and prioritize `site:` matches across API and browser results. */
function finalizeResults(rawItems, { query, sites = [], orgTokens = [], limit = 10, decode = (href) => href, includeQueryTerms = false }) {
  const seen = new Set();
  const mapped = [];
  for (const item of rawItems) {
    const target = decode(item.href || item.url || '');
    if (!target || !/^https?:\/\//i.test(target)) continue;
    const host = hostOf(target);
    let pathname = '/';
    try { pathname = new URL(target).pathname; } catch { continue; }
    const key = `${host}${pathname}`;
    if (!host || seen.has(key)) continue;
    seen.add(key);
    mapped.push({
      title: String(item.title || '').slice(0, 160),
      url: target,
      host,
      tier: classifyHost(host, orgTokens),
      snippet: String(item.snippet || '').replace(/\s+/g, ' ').slice(0, 280)
    });
  }
  let relevant = relevantResults(mapped, { query, orgTokens, includeQueryTerms });
  const primary = relevant.filter((item) => !['social', 'stock'].includes(item.tier));
  relevant = [...primary, ...relevant.filter((item) => ['social', 'stock'].includes(item.tier))];
  // A site: request asks for that site's pages: they come first (the rest stays, so a wrong guess of the address still gives results).
  if (sites.length) {
    const onSite = relevant.filter((item) => sites.some((host) => item.host === host || item.host.endsWith(`.${host}`)));
    relevant = [...onSite, ...relevant.filter((item) => !onSite.includes(item))];
  }
  return { mappedCount: mapped.length, results: relevant.slice(0, limit).map((item, index) => ({ rank: index + 1, ...item })) };
}

async function searchWeb(session, query, { orgTokens = [], limit = 10, apiProviders = null } = {}) {
  const env = session?.env ?? process.env;
  const rawQuery = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const normalized = normalizeQuery(query);
  const q = normalized.text.slice(0, 300);
  if (!q) throw new Error('A search query is required.');
  const tried = [];
  // Every attempt records how long it took (ms since the previous attempt), so a job shows which engine answered and where the time went.
  let lap = Date.now();
  const pushTried = tried.push.bind(tried);
  tried.push = (entry) => { const now = Date.now(); const out = pushTried({ ...entry, ms: now - lap }); lap = now; return out; };
  const allowApi = !env.RESEARCH_SEARCH_ENGINES || /\b(api|geekflare|serper|brave-api|google-cse|serpapi)\b/i.test(env.RESEARCH_SEARCH_ENGINES);
  if (allowApi) {
    const providers = apiProviders || require('../webResearch').API_PROVIDERS;
    for (const provider of providers) {
      if (!provider.enabled(env)) continue;
      const queries = rawQuery !== q ? [rawQuery, q] : [q];
      let bestWeak = null;
      for (const apiQuery of queries) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const raw = await provider.run(apiQuery, { env, signal: session.signal });
            const { mappedCount, results: kept } = finalizeResults(raw, {
              query: q,
              sites: normalized.sites,
              orgTokens,
              limit,
              includeQueryTerms: true
            });
            const usable = kept.filter((item) => !['social', 'stock'].includes(item.tier));
            if (usable.length >= 1) {
              tried.push({ engine: provider.id, outcome: `${kept.length} results` });
              return { engine: provider.id, query: q, results: kept, tried };
            }
            if (kept.length >= 1 && !bestWeak) bestWeak = kept;
            tried.push({ engine: provider.id, outcome: mappedCount ? `${mappedCount} results, ${kept.length} relevant` : 'no results' });
            if (attempt === 0) { await new Promise((resolve) => setTimeout(resolve, 600)); continue; }
          } catch (error) {
            if (session.signal?.aborted) throw error;
            tried.push({ engine: provider.id, outcome: `failed: ${String(error.message).split('\n')[0].slice(0, 100)}` });
            break;
          }
        }
      }
      if (bestWeak) return { engine: provider.id, query: q, results: bestWeak, tried };
    }
  }
  session.warmedEngines = session.warmedEngines || new Set();
  session.blockedEngines = session.blockedEngines || new Set();
  for (const name of engineOrder(env)) {
    const engine = ENGINES[name];
    if (session.blockedEngines.has(name)) { tried.push({ engine: name, outcome: 'skipped (showed a CAPTCHA earlier in this job)' }); continue; }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const results = await session.withPage(async (page) => {
          // A first visit to the engine's front page gives the session ordinary cookies; a bare cold request gets junk results more often.
          if (!session.warmedEngines.has(name) && engine.home) {
            session.warmedEngines.add(name);
            await session.assertPublic(engine.home);
            await page.goto(engine.home, { waitUntil: 'domcontentloaded', timeout: session.limits.pageTimeoutMs }).catch(() => {});
            await page.waitForTimeout(400);
          }
          const url = engine.url(q);
          await session.assertPublic(url);
          const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: session.limits.pageTimeoutMs });
          await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});
          const bodyText = await page.evaluate(() => (document.body ? document.body.innerText.slice(0, 1500) : '')).catch(() => '');
          const blocked = looksBlocked({ title: await page.title().catch(() => ''), text: bodyText, status: response ? response.status() : 0 });
          const raw = await page.evaluate(engine.read);
          if (!raw.length && blocked.blocked) { const error = new Error(blocked.reason); error.blocked = true; throw error; }
          return raw;
        });
        const { mappedCount, results: kept } = finalizeResults(results, {
          query: q,
          sites: normalized.sites,
          orgTokens,
          limit,
          decode: engine.decode
        });
        const minKeep = normalized.sites.length ? 1 : 2;
        if (kept.length < minKeep) {
          tried.push({ engine: name, outcome: mappedCount ? `${mappedCount} results, ${kept.length} relevant (the engine answered with unrelated results)` : 'no results' });
          if (attempt === 0) { await new Promise((resolve) => setTimeout(resolve, 1200)); continue; }
          break;
        }
        tried.push({ engine: name, outcome: `${kept.length} results` });
        return { engine: name, query: q, results: kept, tried };
      } catch (error) {
        if (session.signal?.aborted) throw error;
        if (error.blocked) session.blockedEngines.add(name);
        tried.push({ engine: name, outcome: error.blocked ? 'CAPTCHA or bot wall (not bypassed)' : `failed: ${String(error.message).split('\n')[0].slice(0, 100)}` });
        break;
      }
    }
  }
  const error = new Error(`No search engine returned usable results (${tried.map((item) => `${item.engine}: ${item.outcome}`).join('; ')}).`);
  error.tried = tried;
  throw error;
}

/** Image search in the browser (Bing Images' public page). Returns candidates with the image address and the page that shows it. */
async function searchImages(session, query, { limit = 24 } = {}) {
  const q = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!q) throw new Error('An image search query is required.');
  const raw = await session.withPage(async (page) => {
    const url = `https://www.bing.com/images/search?${new URLSearchParams({ q, form: 'HDRSC2', first: '1', qft: '+filterui:photo-photo' })}`;
    await session.assertPublic(url);
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: session.limits.pageTimeoutMs });
    await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});
    await page.evaluate(() => window.scrollBy(0, 1400)).catch(() => {});
    await page.waitForTimeout(500);
    const items = await page.evaluate(() => [...document.querySelectorAll('a.iusc')].map((a) => {
      try { const m = JSON.parse(a.getAttribute('m') || '{}'); return { imageUrl: m.murl || '', pageUrl: m.purl || '', title: m.t || '', thumb: m.turl || '' }; } catch { return null; }
    }).filter(Boolean));
    if (!items.length) {
      const text = await page.evaluate(() => (document.body ? document.body.innerText.slice(0, 1500) : '')).catch(() => '');
      const blocked = looksBlocked({ title: await page.title().catch(() => ''), text, status: response ? response.status() : 0 });
      if (blocked.blocked) { const error = new Error(blocked.reason); error.blocked = true; throw error; }
    }
    return items;
  });
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!/^https?:\/\//i.test(item.imageUrl) || seen.has(item.imageUrl)) continue;
    seen.add(item.imageUrl);
    const pageHost = hostOf(item.pageUrl);
    out.push({ imageUrl: item.imageUrl, pageUrl: item.pageUrl, title: String(item.title).replace(/<[^>]+>/g, '').slice(0, 160), pageHost, imageHost: hostOf(item.imageUrl) });
    if (out.length >= limit) break;
  }
  return { engine: 'bing-images', query: q, results: out };
}

module.exports = { normalizeQuery, relevantResults, searchWeb, searchImages, classifyHost, decodeDuckDuckGoUrl, decodeBingUrl, hostOf, engineOrder };
