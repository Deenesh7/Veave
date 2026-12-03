/**
 * Network safety for the research browser.
 *
 *   assertPublic     the address must be http(s), carry no credentials and resolve only to public IPs (SSRF / private-network guard)
 *   RobotsCache      robots.txt of every origin is read once and honoured before a page is opened
 *   looksBlocked     a CAPTCHA, bot wall or login wall is detected and reported; it is never solved or bypassed
 */
const capture = require('../../../clone/websiteCaptureService');

const UA = 'Mozilla/5.0 (compatible; VeaveResearchBot/1.0; +https://veave.ai/bot)';
const ROBOTS_TOKEN = 'VeaveResearchBot';

const BLOCK_TEXT = /captcha|are you (?:a )?(?:human|robot)|verify (?:that )?you are (?:a )?human|unusual traffic|automated queries|access denied|request blocked|enable javascript and cookies to continue|checking your browser before accessing|attention required|just a moment\.\.\./i;

/** True when the page is a bot wall, CAPTCHA or access-control page. */
function looksBlocked({ title = '', text = '', status = 200 } = {}) {
  if ([401, 403, 429, 451].includes(status)) return { blocked: true, reason: `the site refused automated access (HTTP ${status})` };
  const head = `${title}\n${String(text).slice(0, 1500)}`;
  if (BLOCK_TEXT.test(head) && String(text).length < 4000) return { blocked: true, reason: 'the page is a CAPTCHA or bot-protection wall (not bypassed)' };
  return { blocked: false, reason: '' };
}

class RobotsCache {
  constructor({ fetchText, ttlMs = 30 * 60 * 1000 } = {}) {
    this.fetchText = fetchText;
    this.ttlMs = ttlMs;
    this.cache = new Map();
  }

  async rulesFor(origin) {
    const hit = this.cache.get(origin);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.rules;
    let rules = { disallow: [], allow: [] };
    try {
      const text = await this.fetchText(new URL('/robots.txt', origin).href);
      rules = parseRobotsFor(text);
    } catch { /* no readable robots.txt means no restriction was published */ }
    this.cache.set(origin, { at: Date.now(), rules });
    return rules;
  }

  async allowed(url) {
    let origin;
    try { origin = new URL(url).origin; } catch { return false; }
    const rules = await this.rulesFor(origin);
    return !capture.isRobotsDisallowed(rules, url);
  }
}

/** Rules of this bot's own group when robots.txt has one, otherwise of `*`. */
function parseRobotsFor(text = '') {
  const own = [];
  const lines = String(text).split(/\r?\n/);
  let ownGroup = false;
  let sawRule = false;
  for (const raw of lines) {
    const line = raw.replace(/#.*$/, '').trim();
    const match = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!match) continue;
    const field = match[1].toLowerCase();
    if (field === 'user-agent') {
      if (sawRule) { ownGroup = false; sawRule = false; }
      if (match[2].trim().toLowerCase() === ROBOTS_TOKEN.toLowerCase()) ownGroup = true;
    } else if (field === 'disallow' || field === 'allow') {
      sawRule = true;
      if (ownGroup) own.push(line);
    }
  }
  const star = capture.parseRobots(text);
  if (!own.length) return star;
  return capture.parseRobots(`User-agent: *\n${own.join('\n')}`);
}

/** DNS answers are cached briefly so the per-request browser check stays cheap. */
function createHostGuard({ validate = capture.validatePublicUrl, ttlMs = 60_000 } = {}) {
  const verdicts = new Map();
  return async function assertPublic(value) {
    let parsed;
    try { parsed = new URL(value); } catch { throw new Error('Not a valid web address.'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Only http and https addresses are allowed.');
    if (parsed.username || parsed.password) throw new Error('Addresses with credentials are not allowed.');
    const host = parsed.host;
    const hit = verdicts.get(host);
    if (hit && Date.now() - hit.at < ttlMs) {
      if (hit.error) throw new Error(hit.error);
      return new URL(value);
    }
    try {
      const url = await validate(value);
      verdicts.set(host, { at: Date.now() });
      return url;
    } catch (error) {
      verdicts.set(host, { at: Date.now(), error: error.message });
      throw error;
    }
  };
}

module.exports = { UA, ROBOTS_TOKEN, looksBlocked, RobotsCache, parseRobotsFor, createHostGuard };
