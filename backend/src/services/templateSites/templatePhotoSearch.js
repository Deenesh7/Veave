/**
 * A real photograph for one picture of a template site, found on the web BEFORE one is generated. The same discovery path as a new
 * website (search the photo sources, download, check the bytes, judge the pixels with a vision model) is used for one slot. A photo is
 * only accepted when a vision model has looked at it and found it fits; a caption alone is not enough. Returns null when nothing fits,
 * and the caller then asks the image model to make the picture.
 */
const sharp = require('sharp');
const logger = require('../../utils/logger');

const SIZES = { '16:9': [1600, 900], '4:3': [1400, 1050], '1:1': [1200, 1200] };
const enabled = () => String(process.env.IMAGE_SEARCH_FIRST || 'true').toLowerCase() !== 'false';
const timeoutMs = () => Number.parseInt(process.env.IMAGE_SEARCH_FIRST_TIMEOUT_MS, 10) || 60000;
// Search engines want a few concrete words, not a sentence ("medical students in a bright anatomy lab" -> the same, cut at 8 words).
const minScore = () => { const value = Number.parseFloat(process.env.IMAGE_SEARCH_FIRST_MIN_SCORE); return Number.isFinite(value) ? value : 0.75; };
// What makes a found photo wrong for someone else's website, even when it shows the subject (found live: another university's famous
// hall for a medical college's hero, and a blurry phone snapshot of a dissection with students' faces and college logos).
const strictRules = (own) => `STRICT RULES FOR THIS WEBSITE (the photo is published on ${own || 'the organisation'}'s own website, as if it were theirs):
- contradicts = true when it shows a famous or recognisable building, landmark or campus of a specific real place or institution${own ? ` other than ${own}` : ''}; a generic, unidentifiable scene is fine.
- contradicts = true for blood, organs, corpses, injuries or anything disturbing; for close-up, clearly identifiable faces of individual people; for children as the main subject.
- textOrWatermark = true for readable logos, institution names or crests on clothing, signs or buildings, and for any caption or watermark.
- quality is at most 3 for an amateur phone snapshot: blur, noise, poor or mixed lighting, cluttered background, tilted or awkward framing. A website needs a clean, well-lit, professional-looking photograph.`;
const queryOf = (subject) => String(subject || '').replace(/[^\p{L}\p{N}\s'-]+/gu, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 14).join(' ');

/**
 * @param {object} p
 * @param {object} p.plan    the website plan (plan.identity says what the website is)
 * @param {object} p.entry   { key, subject, aspect, page, section, alt }
 * @param {object} p.taken   { sha256: Set, hashes: [] } pictures already used on the site (no duplicates)
 * @returns {Promise<{ buffer, width, height, credit } | null>}
 */
async function findPhoto({ plan, entry, taken, signal, deps = {}, excludeUrls = new Set() }) {
  if (!enabled()) return null;
  const { imageConfig } = require('../ai/images/imageConfig');
  const discovery = require('../ai/images/imageDiscoveryService');
  const { searchTopic } = require('../ai/images/imageSources');
  const { makeVision, makeAsk } = require('../ai/workers/modelClients');
  const base = imageConfig();
  // A found photo stands in for a picture made to measure, so it must be at least as good: a higher bar than a new website's slots.
  const cfg = { ...base, evalMinScore: Math.max(base.evalMinScore, minScore()), evalHeroMinScore: Math.max(base.evalHeroMinScore, minScore() + 0.05), evalMinSubject: Math.max(base.evalMinSubject, 0.7) };
  // Without a vision model nothing can confirm what a found photo shows, so nothing found is used.
  const looker = deps.vision !== undefined ? deps.vision : (cfg.visionEval ? makeVision({ model: cfg.visionModel, signal }) : null);
  if (!looker) return null;
  const identity = plan?.identity || {};
  const own = identity.namePlaceholder ? '' : String(identity.name || '');
  const vision = (input) => looker({ ...input, user: `${input.user}\n\n${strictRules(own)}` });
  const query = queryOf(entry.subject);
  if (query.split(' ').length < 2) return null;
  const aspect = SIZES[entry.aspect] ? entry.aspect : '16:9';
  const requirement = {
    slot: entry.key, page: entry.page || 'site', route: entry.page || '/', section: entry.section || (aspect === '16:9' ? 'hero' : 'section'), category: aspect === '16:9' ? 'hero' : 'section image',
    query, alternates: identity.category ? [`${query} ${identity.category}`.split(' ').slice(0, 9).join(' ')] : [], subject: entry.subject, altHint: entry.alt || entry.subject,
    style: 'natural, authentic photography', avoid: [], aspect, hero: aspect === '16:9', orientation: aspect === '1:1' ? 'any' : 'landscape', sectionSummary: entry.alt || ''
  };
  const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs())]);
  const startedAt = Date.now();
  let result;
  try {
    result = await discovery.fulfilSlot(requirement, {
      cfg, env: process.env, signal: deadline, taken: taken || { sha256: new Set(), hashes: [] }, scope: `template:${entry.key}`,
      download: deps.download || require('../ai/remoteImageLocalizer').downloadPublicImage,
      // Photos already used on the site, or refused as a repeat of one, are never offered again.
      search: async (q, options) => {
        const result = await (deps.search || ((query, opts) => searchTopic(query, { ...opts, env: opts.env || process.env })))(q, options);
        return { ...result, candidates: (result.candidates || []).filter((item) => !excludeUrls.has(item.url)) };
      },
      vision, ask: deps.ask !== undefined ? deps.ask : makeAsk({ maxTokens: 300, signal }),
      site: { name: identity.namePlaceholder ? '' : (identity.name || ''), industry: identity.category || '', subject: identity.organizationType || '' }
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    logger.warn(`Photo search for "${query}" failed: ${error.message}`);
    return null;
  }
  if (!result?.ok) {
    logger.info(`No real photo fits "${query}" (${result?.missing?.code || 'nothing found'}, ${Math.round((Date.now() - startedAt) / 1000)}s); it will be generated.`);
    return null;
  }
  const { asset, file } = result;
  if (!asset.evaluation?.visuallyVerified) return null;
  const { quality = 0, composition = 0 } = asset.evaluation.scores || {};
  if (quality < 0.6 || composition < 0.5) {
    logger.info(`The photo found for "${query}" looks too amateur for a website (quality ${quality}, composition ${composition}); it will be generated.`);
    return null;
  }
  const [width, height] = SIZES[aspect];
  const position = asset.objectPosition ? 'attention' : 'centre';
  const buffer = await sharp(Buffer.from(file.content, 'base64')).resize({ width, height, fit: 'cover', position }).jpeg({ quality: 84, mozjpeg: true }).toBuffer();
  logger.info(`Found a real photo for "${query}" on ${asset.provider} (score ${asset.evaluation.score}, ${Math.round((Date.now() - startedAt) / 1000)}s).`);
  return {
    buffer, width, height, alt: asset.alt,
    credit: { provider: asset.provider, creator: asset.creator || '', license: asset.license || '', licenseUrl: asset.licenseUrl || '', pageUrl: asset.sourcePage || '', sourceUrl: asset.sourceUrl }
  };
}

module.exports = { findPhoto, enabled, queryOf };
