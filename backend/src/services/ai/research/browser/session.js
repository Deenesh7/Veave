/**
 * ResearchSession: one isolated Chromium (Playwright) for one generation job.
 *
 *   - its own browser and incognito-style context (no shared cookies or storage with any other job) that is closed when the job ends
 *   - headless by default; RESEARCH_BROWSER_HEADED=true opens a visible window (slowed down) so a developer can watch it browse
 *   - every request the browser makes (pages, redirects, scripts, images, XHR) is checked against the public-network rule
 *   - robots.txt is read before a page is opened; CAPTCHAs / bot walls are reported and never bypassed
 *   - hard limits: pages, time per page, retries, politeness delay per host, overall time
 *
 * Nothing here decides what to research: the model calls the tools (tools.js) and this class only does the browsing safely.
 */
const { newGuardedContext } = require('../../../security/browserGuard'); // untrusted pages: every connection checked at connect time (WP2 / F-SEC5)
const { untrustedFetch } = require('../../../security/networkPolicy'); // every download of an untrusted URL: DNS-pinned, redirects re-validated (WP2 / F-SEC5)
const { chromium } = require('playwright');
const { launchChromium } = require('../../../browser/launchChromium');
const { UA, looksBlocked, RobotsCache, createHostGuard } = require('./safety');
const { autoScroll, extractInPage } = require('./pageExtractor');

const int = (value, fallback) => { const n = Number.parseInt(value, 10); return Number.isFinite(n) && n > 0 ? n : fallback; };
const flag = (value, fallback) => (value === undefined || value === '' ? fallback : String(value).toLowerCase() === 'true');

// The page budget has its own setting: RESEARCH_MAX_PAGES (often 6) belongs to the older subject-research worker (webResearch.js), and
// reading it here capped the browser agent at 6 pages while its instructions ask for 8-12.
function researchLimits(env = process.env, overrides = {}) {
  return {
    maxIterations: int(env.RESEARCH_MAX_ITERATIONS, 28), maxPages: int(env.BROWSER_RESEARCH_MAX_PAGES, 20), maxSearches: int(env.RESEARCH_MAX_SEARCHES, 14),
    maxImageSearches: int(env.RESEARCH_MAX_IMAGE_SEARCHES, 6), maxImageInspections: int(env.RESEARCH_MAX_IMAGE_INSPECTIONS, 40), maxSelectedImages: int(env.RESEARCH_MAX_SELECTED_IMAGES, 14),
    pageTimeoutMs: int(env.RESEARCH_PAGE_TIMEOUT_MS, 25000), totalTimeoutMs: int(env.RESEARCH_TOTAL_TIMEOUT_MS, 8 * 60 * 1000),
    retries: Math.min(3, int(env.RESEARCH_RETRIES, 1)), hostDelayMs: int(env.RESEARCH_HOST_DELAY_MS, 400), toolResultChars: int(env.RESEARCH_TOOL_RESULT_CHARS, 7000),
    ...overrides
  };
}

const normalize = (value) => {
  try {
    const url = new URL(value);
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) if (/^(utm_|fbclid|gclid|mc_)/i.test(key)) url.searchParams.delete(key);
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');
    return url.href.replace(/\/$/, '');
  } catch { return String(value || ''); }
};

const { readPdfText, isPdfUrl, isPdfBytes } = require('./pdfReader');

class ResearchError extends Error {
  constructor(message, code, { retryable = false } = {}) { super(message); this.name = 'ResearchError'; this.code = code; this.retryable = retryable; }
}

class ResearchSession {
  /**
   * @param options { env, limits, signal, log, browserType, validate, onEvent }
   *   validate  async (url) => URL, throws for anything that is not a public http(s) address (injected so tests can allow a local server)
   */
  constructor({ env = process.env, limits = null, signal = null, log = null, browserType = chromium, validate = null, onEvent = () => {} } = {}) {
    this.env = env;
    this.limits = limits || researchLimits(env);
    this.signal = signal;
    this.log = log;
    this.browserType = browserType;
    this.assertPublic = createHostGuard(validate ? { validate } : {});
    // A caller-injected check (tests standing in for public sites) also governs the browser proxy and downloads; production passes none.
    this.injectedValidate = validate || null;
    this.onEvent = onEvent;
    this.headed = flag(env.RESEARCH_BROWSER_HEADED, false);
    this.robots = new RobotsCache({ fetchText: (url) => this.fetchText(url) });
    this.pages = new Map();
    this.visits = [];
    this.failures = [];
    this.searches = [];
    this.timings = { launchMs: null, searches: [] };
    this.screenshots = new Map();
    this.counters = { pages: 0, searches: 0, imageSearches: 0, imageInspections: 0, blocked: 0 };
    this.lastByHost = new Map();
    this.startedAt = Date.now();
    this.browser = null;
    this.context = null;
  }

  get timeLeftMs() { return this.limits.totalTimeoutMs - (Date.now() - this.startedAt); }

  checkAlive() {
    this.signal?.throwIfAborted();
    if (this.timeLeftMs <= 0) throw new ResearchError('The research time budget is used up.', 'TIME_BUDGET');
  }

  async start() {
    const launchStarted = Date.now();
    try { await this.launch(); } finally { this.timings.launchMs = Date.now() - launchStarted; }
  }

  async launch() {
    const executablePath = this.env.PLAYWRIGHT_CHROMIUM_PATH || undefined;
    this.browser = this.headed
      ? await this.browserType.launch({ headless: false, slowMo: int(this.env.RESEARCH_BROWSER_SLOWMO_MS, 120), timeout: 60000, ...(executablePath ? { executablePath } : {}) })
      : await launchChromium({ browserType: this.browserType });
    this.context = await newGuardedContext(this.browser, {
      userAgent: UA, viewport: { width: 1366, height: 860 }, locale: 'en-US', acceptDownloads: false, serviceWorkers: 'block',
      permissions: [], javaScriptEnabled: true, bypassCSP: false, ignoreHTTPSErrors: false
    }, { validate: this.injectedValidate });
    this.context.setDefaultNavigationTimeout(this.limits.pageTimeoutMs);
    this.context.setDefaultTimeout(this.limits.pageTimeoutMs);
    // Every request the browser makes goes through the same public-network check, redirects and sub-resources included.
    await this.context.route('**/*', async (route) => {
      const request = route.request();
      const url = request.url();
      try {
        if (/^(data|blob|about):/i.test(url)) return await route.continue();
        if (['media', 'font', 'websocket', 'eventsource', 'manifest'].includes(request.resourceType())) return await route.abort('blockedbyclient');
        await this.assertPublic(url);
        return await route.continue();
      } catch (error) {
        if (request.isNavigationRequest()) this.failures.push({ url, reason: `blocked by the network policy: ${error.message}` });
        return route.abort('blockedbyclient').catch(() => {});
      }
    });
    this.log?.info(`research browser started (${this.headed ? 'visible' : 'headless'}).`);
  }

  async close() {
    const browser = this.browser;
    this.browser = null;
    this.context = null;
    if (browser) await browser.close().catch(() => {});
  }

  /** A plain HTTP read used for robots.txt: same public-network rule, no cookies, short timeout, no redirects to private hosts. */
  async fetchText(url) {
    let current = url;
    for (let hop = 0; hop < 3; hop += 1) {
      await this.assertPublic(current);
      const response = await untrustedFetch(current, { validate: this.injectedValidate, redirect: 'manual', headers: { 'user-agent': UA, accept: 'text/plain,*/*;q=0.5' }, signal: this.signal ? AbortSignal.any([this.signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000) });
      if (response.status >= 300 && response.status < 400 && response.headers.get('location')) { current = new URL(response.headers.get('location'), current).href; continue; }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return (await response.text()).slice(0, 200000);
    }
    throw new Error('too many redirects');
  }

  async politeness(url) {
    let host = '';
    try { host = new URL(url).host; } catch { return; }
    const wait = this.lastByHost.get(host) ? this.limits.hostDelayMs - (Date.now() - this.lastByHost.get(host)) : 0;
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastByHost.set(host, Date.now());
  }

  /** Open a fresh page, run `work(page)`, always close it. */
  async withPage(work) {
    this.checkAlive();
    if (!this.context) throw new ResearchError('The research browser is not running.', 'NO_BROWSER');
    const page = await this.context.newPage();
    const abort = () => page.close().catch(() => {});
    this.signal?.addEventListener('abort', abort, { once: true });
    try { return await work(page); }
    finally { this.signal?.removeEventListener('abort', abort); await page.close().catch(() => {}); }
  }

  /**
   * Open a page, let it render, scroll for lazy content, read it. Retries transient failures. The result is kept for the job
   * (so the same address is never read twice) and every visit is recorded.
   */
  async openPage(url, { via = 'direct', force = false } = {}) {
    this.checkAlive();
    const key = normalize(url);
    const known = this.pages.get(key);
    if (known && !force) return { ...known, cached: true };
    if (this.counters.pages >= this.limits.maxPages) throw new ResearchError(`The page budget (${this.limits.maxPages}) is used up.`, 'PAGE_BUDGET');
    await this.assertPublic(url);
    if (!(await this.robots.allowed(url))) {
      this.failures.push({ url, reason: 'disallowed by robots.txt' });
      throw new ResearchError('robots.txt of this site does not allow automated access to this page. It was skipped.', 'ROBOTS');
    }
    let lastError;
    for (let attempt = 0; attempt <= this.limits.retries; attempt += 1) {
      try {
        await this.politeness(url);
        // A PDF is read as a document (its text layer), not rendered: by its address, or when the browser turns the page into a download.
        let record;
        if (isPdfUrl(url)) record = await this.readPdf(url);
        else {
          try { record = await this.withPage((page) => this.readPage(page, url)); } catch (error) {
            if (!/Download is starting|net::ERR_ABORTED/i.test(error?.message || '')) throw error;
            try { record = await this.readPdf(url); } catch (pdfError) { if (pdfError?.code === 'NOT_A_DOCUMENT') throw error; throw pdfError; }
          }
        }
        if (record.blocked) { this.counters.blocked += 1; this.failures.push({ url, reason: record.blockReason }); throw new ResearchError(record.blockReason, 'BLOCKED'); }
        this.counters.pages += 1;
        record.via = via;
        this.pages.set(key, record);
        if (record.finalUrl && normalize(record.finalUrl) !== key) this.pages.set(normalize(record.finalUrl), record);
        this.visits.push({ url: record.finalUrl || url, title: record.title, at: record.fetchedAt, via });
        this.onEvent({ type: 'page', url: record.finalUrl || url, title: record.title });
        return record;
      } catch (error) {
        lastError = error;
        if (error instanceof ResearchError && !error.retryable) throw error;
        if (this.signal?.aborted) throw error;
        const transient = /timeout|net::ERR_(?:CONNECTION|TIMED_OUT|NETWORK|EMPTY|HTTP2)|Target closed|Navigation failed/i.test(error.message || '');
        if (!transient || attempt === this.limits.retries) break;
        await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
      }
    }
    this.failures.push({ url, reason: String(lastError?.message || 'the page could not be opened').slice(0, 200) });
    const reason = String(lastError?.message || lastError).split('\n')[0].slice(0, 180);
    const hint = /ERR_SSL|ERR_CERT|SSL/i.test(reason) ? ' This site\'s secure connection is broken; do not retry it. Use the organisation\'s main website or another address from the search results.' : (/ERR_NAME_NOT_RESOLVED|ENOTFOUND/i.test(reason) ? ' That address does not exist; take an address from the search results instead of guessing one.' : '');
    throw lastError instanceof ResearchError ? lastError : new ResearchError(`The page could not be opened: ${reason}.${hint}`, 'LOAD_FAILED');
  }

  async readPage(page, url) {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.limits.pageTimeoutMs });
    // Single-page apps keep rendering after the first load: wait for the network to go quiet, but never for long.
    await page.waitForLoadState('networkidle', { timeout: 4500 }).catch(() => {});
    const finalUrl = page.url();
    await this.assertPublic(finalUrl);
    if (normalize(finalUrl) !== normalize(url) && !(await this.robots.allowed(finalUrl))) throw new ResearchError('The page redirected to an address that robots.txt does not allow.', 'ROBOTS');
    await autoScroll(page);
    await page.waitForTimeout(250);
    const data = await page.evaluate(extractInPage, { maxText: 60000 });
    const status = response ? response.status() : 0;
    const blocked = looksBlocked({ title: data.title, text: data.text, status });
    if (status >= 400 && !blocked.blocked) throw new ResearchError(`The page answered HTTP ${status}.`, 'HTTP_ERROR');
    return { url, finalUrl, status, fetchedAt: new Date().toISOString(), ...data, blocked: blocked.blocked, blockReason: blocked.reason };
  }

  /**
   * A PDF read as text: fetched over the public-network rule (every redirect hop checked, robots.txt for the final address), size-limited,
   * and returned as a page record (kind 'pdf') whose text, headings and tables are what the document's text layer says.
   */
  async readPdf(url) {
    const maxBytes = Number.parseInt(this.env.RESEARCH_PDF_MAX_BYTES, 10) || 15 * 1024 * 1024;
    let current = url;
    let response = null;
    for (let hop = 0; hop < 5; hop += 1) {
      await this.assertPublic(current);
      response = await untrustedFetch(current, { validate: this.injectedValidate, redirect: 'manual', headers: { 'user-agent': UA, accept: 'application/pdf,*/*;q=0.5' }, signal: this.signal ? AbortSignal.any([this.signal, AbortSignal.timeout(this.limits.pageTimeoutMs)]) : AbortSignal.timeout(this.limits.pageTimeoutMs) });
      if (response.status >= 300 && response.status < 400 && response.headers.get('location')) { current = new URL(response.headers.get('location'), current).href; response = null; continue; }
      break;
    }
    if (!response) throw new ResearchError('The document redirected too many times.', 'LOAD_FAILED');
    if (normalize(current) !== normalize(url) && !(await this.robots.allowed(current))) throw new ResearchError('The document redirected to an address that robots.txt does not allow.', 'ROBOTS');
    if (!response.ok) throw new ResearchError(`The document answered HTTP ${response.status}.`, 'HTTP_ERROR');
    const declared = Number.parseInt(response.headers.get('content-length'), 10);
    if (declared > maxBytes) throw new ResearchError(`The document is too large to read (${Math.round(declared / 1048576)} MB; the limit is ${Math.round(maxBytes / 1048576)} MB).`, 'TOO_LARGE');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) throw new ResearchError(`The document is too large to read (over ${Math.round(maxBytes / 1048576)} MB).`, 'TOO_LARGE');
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);
    if (!isPdfBytes(buffer)) throw new ResearchError('The address did not return a PDF document.', 'NOT_A_DOCUMENT');
    let doc;
    try { doc = await readPdfText(buffer, { maxPages: Number.parseInt(this.env.RESEARCH_PDF_MAX_PAGES, 10) || 40, signal: this.signal }); } catch (error) { throw new ResearchError(`The document could not be read: ${error.message}.`, 'UNREADABLE'); }
    const name = decodeURIComponent((() => { try { return new URL(current).pathname.split('/').pop(); } catch { return ''; } })());
    return {
      url, finalUrl: current, status: response.status, fetchedAt: new Date().toISOString(), kind: 'pdf',
      title: doc.title || name || 'PDF document', description: `PDF document, ${doc.pageCount} page(s)${doc.pagesRead < doc.pageCount ? `, the first ${doc.pagesRead} read` : ''}${doc.scanned ? '; it has little or no text layer (a scan), so its contents cannot be read as text' : ''}`,
      siteName: '', canonical: '', lang: '', headings: doc.headings, paragraphs: [], text: doc.text, tables: doc.tables, links: [], contacts: { emails: doc.emails, phones: [] },
      images: [], structured: [], nextUrl: null, pageLinks: [], licenseHint: '', copyright: '', blocked: false, blockReason: '', document: { pages: doc.pageCount, pagesRead: doc.pagesRead, scanned: doc.scanned }
    };
  }

  /** Screenshot of a page (viewport JPEG) for the design step. Same checks as any page. */
  async screenshot(url, { fullPage = false } = {}) {
    this.checkAlive();
    await this.assertPublic(url);
    if (!(await this.robots.allowed(url))) throw new ResearchError('robots.txt of this site does not allow automated access to this page.', 'ROBOTS');
    await this.politeness(url);
    return this.withPage(async (page) => {
      await page.setViewportSize({ width: 1366, height: 860 });
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.limits.pageTimeoutMs });
      await page.waitForLoadState('networkidle', { timeout: 4500 }).catch(() => {});
      await this.assertPublic(page.url());
      const text = await page.evaluate(() => (document.body ? document.body.innerText.slice(0, 1500) : '')).catch(() => '');
      const blocked = looksBlocked({ title: await page.title().catch(() => ''), text, status: response ? response.status() : 0 });
      if (blocked.blocked) throw new ResearchError(blocked.reason, 'BLOCKED');
      const buffer = await page.screenshot({ type: 'jpeg', quality: 70, fullPage });
      this.screenshots.set(normalize(url), buffer);
      return { buffer, finalUrl: page.url() };
    });
  }

  getPage(url) { return this.pages.get(normalize(url)) || null; }

  /** Addresses the job has seen on pages and search results: the only ones navigate_to_page may follow. */
  hasDiscovered(url) {
    const key = normalize(url);
    for (const record of this.pages.values()) if (record.links?.some((link) => normalize(link.url) === key) || normalize(record.nextUrl) === key) return true;
    return this.searches.some((search) => search.results.some((result) => normalize(result.url) === key));
  }
}

module.exports = { ResearchSession, ResearchError, researchLimits, normalize };
