/**
 * Google Drive as a picture and video source for the AI website pipeline (used instead of web research and image generation when the
 * user's "Use Google Drive Media" setting is on).
 *
 *   index (names, folders, descriptions, sizes, dimensions; nothing downloaded)
 *     -> for each picture slot: search terms from the section context -> text ranking -> optional vision check of the best few
 *     -> download only the chosen file -> crop to the slot's frame -> the existing site storage (public/images/gen-<key>.jpg)
 *   videos: the best MP4/WebM per page is imported as a site asset and set behind the page's first section.
 *
 * A slot with no suitable file is reported as missing (never filled from the web or generated). Drive links and tokens never reach the
 * website: only the imported copy and the Drive file id (as metadata on the asset) are kept.
 */
const sharp = require('sharp');
const drive = require('./googleDriveService');
const logger = require('../../utils/logger');

const SIZES = { '16:9': [1600, 900], '4:3': [1200, 900], '1:1': [1000, 1000] };
const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'our', 'your', 'its', 'into', 'about', 'photo', 'photograph', 'picture', 'image', 'images', 'pic', 'jpg', 'jpeg', 'png', 'webp', 'mp4', 'img', 'dsc', 'copy', 'final', 'new', 'one', 'two', 'showing', 'shows', 'realistic', 'scene', 'welcoming', 'real', 'website', 'page', 'home', 'section']);
const CAMERA_NAME = /^(img|dsc|dscn|dscf|pxl|mvimg|photo|image|whatsapp image|screenshot|vid|mov|video)[-_ ]?[\d_ -]{3,}/i;
const NOT_PHOTO = /(^|[^a-z])(logo|icon|favicon|screenshot|screen shot|sprite|wireframe|mockup|brochure|certificate|letterhead|banner ad)([^a-z]|$)/i;

const SYNONYMS = [
  [/campus|home|hero|welcome|overview|institution|university|college|school|institute/, ['campus', 'building', 'buildings', 'aerial', 'entrance', 'gate', 'block', 'university', 'college']],
  [/about|history|heritage|story|mission|vision|founder|leadership/, ['building', 'history', 'heritage', 'founder', 'legacy', 'campus', 'chancellor', 'leadership']],
  [/academic|course|programme|program|department|curriculum|school of|faculty|teaching|study|studies/, ['classroom', 'lecture', 'class', 'students', 'teaching', 'faculty', 'academic', 'library', 'hall', 'lab']],
  [/research|innovation|laborator|lab\b|science|scientist|experiment|clinical|development/, ['research', 'laboratory', 'lab', 'scientist', 'experiment', 'microscope', 'innovation', 'equipment']],
  [/admission|apply|enrol|application|intake|scholarship/, ['admission', 'students', 'orientation', 'counselling', 'counseling', 'application', 'welcome', 'registration']],
  [/life|event|sport|festival|club|culture|hostel|canteen|activit|student/, ['students', 'event', 'events', 'festival', 'sports', 'cultural', 'hostel', 'canteen', 'celebration', 'club']],
  [/achiev|award|recognition|ranking|rank|accredit|honou?r|milestone/, ['award', 'awards', 'trophy', 'ceremony', 'convocation', 'recognition', 'felicitation', 'rank', 'achievement']],
  [/contact|reach|visit|location|address|enquir|inquir/, ['campus', 'entrance', 'building', 'reception', 'gate']],
  [/hospital|clinic|medical|health|patient|doctor|care|nursing/, ['hospital', 'clinic', 'doctor', 'patient', 'surgery', 'ward', 'medical', 'nurse', 'operation']],
  [/video|tour|intro|promo|overview/, ['intro', 'introduction', 'promo', 'tour', 'overview', 'walkthrough', 'campus']]
];

const stem = (word) => (word.length > 5 && word.endsWith('es') ? word.slice(0, -2) : word.length > 4 && word.endsWith('s') ? word.slice(0, -1) : word);
function tokens(text) {
  return [...new Set(String(text || '').toLowerCase().replace(/\.[a-z0-9]{2,4}$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^a-z0-9]+/).filter((word) => word.length >= 3 && !STOP.has(word) && !/^\d+$/.test(word)).map(stem))];
}

/** What to look for, from the section's own context: [{ term, weight }]. */
function queryTerms({ plan = {}, entry = {}, page = null }) {
  const identity = plan.identity || {};
  const topic = new Map();
  const add = (map, word, weight) => { if (!map.has(word) || map.get(word) < weight) map.set(word, weight); };
  const subjectWords = [...tokens(entry.subject), ...tokens(entry.alt), ...tokens(entry.page === '/' ? 'home campus' : String(entry.page || '').replace(/[/-]/g, ' ')), ...(page ? [...tokens(page.name), ...tokens(page.description)] : [])];
  for (const word of subjectWords) add(topic, word, 1);
  const raw = `${entry.subject || ''} ${entry.alt || ''} ${entry.page || ''} ${page?.name || ''} ${page?.route || ''}`.toLowerCase();
  for (const [pattern, extra] of SYNONYMS) if (pattern.test(raw)) for (const word of extra) add(topic, stem(word), 0.7);
  const org = new Map();
  for (const word of [...tokens(identity.name), ...tokens(identity.organizationType), ...tokens(identity.category)]) add(org, word, 0.35);
  for (const word of topic.keys()) org.delete(word);
  return [...[...topic].map(([term, weight]) => ({ term, weight, topic: true })), ...[...org].map(([term, weight]) => ({ term, weight, topic: false }))];
}

const same = (a, b) => a === b || (Math.min(a.length, b.length) >= 5 && (a.startsWith(b) || b.startsWith(a)));
const FIELD = { name: 1, folders: 0.9, description: 1.1 };

/** How well a file's name, folders and description match the terms (each term counts once, by its best field). */
function textScore(item, terms) {
  const fields = { name: tokens(item.name), folders: tokens((item.folders || []).join(' ')), description: tokens(item.description) };
  let score = 0; let topic = 0; const hits = [];
  for (const { term, weight, topic: isTopic } of terms) {
    let best = 0;
    for (const [field, words] of Object.entries(fields)) if (words.some((word) => same(word, term))) best = Math.max(best, FIELD[field]);
    if (best) { score += weight * best; if (isTopic) topic += weight * best; hits.push(term); }
  }
  return { score, topic, hits };
}

/** Quality and fit (never enough to make a file relevant on its own): resolution, orientation, shape for the frame. */
function fitBonus(item, { aspect = '4:3', hero = false } = {}) {
  let bonus = 0;
  const long = Math.max(item.width || 0, item.height || 0);
  const ratio = item.width && item.height ? item.width / item.height : 0;
  if (long >= 2400) bonus += 0.4; else if (long >= 1600) bonus += 0.3; else if (long >= 1000) bonus += 0.1; else if (long) bonus -= 0.4;
  if (ratio) {
    if (hero || aspect === '16:9') bonus += ratio >= 1.4 ? 0.5 : ratio >= 1.15 ? 0.15 : -0.6;
    else if (aspect === '1:1') bonus += ratio >= 0.8 && ratio <= 1.3 ? 0.3 : 0;
    else bonus += ratio >= 1.15 && ratio <= 1.9 ? 0.3 : ratio < 0.8 ? -0.4 : 0;
  }
  return bonus;
}

const MIN_TOPIC = () => Number.parseFloat(process.env.DRIVE_MIN_TOPIC_SCORE) || 0.7;
const VIDEO_MAX = () => Number.parseInt(process.env.TEMPLATE_VIDEO_MAX_BYTES, 10) || 25 * 1024 * 1024;
const PICTURE_DOWNLOAD_MAX = () => Number.parseInt(process.env.DRIVE_PICTURE_MAX_BYTES, 10) || 40 * 1024 * 1024;

/**
 * @param {object} p
 * @param {string} p.userId
 * @param {string} [p.siteId]
 * @param {Array}  [p.links]       Drive links written in the owner's instruction ([{ kind, id, resourceKey }]). When there are any, ONLY
 *                                 those are read (the owner need not own them), and the global "Use Google Drive Media" setting is not needed.
 * @param {function} [p.onState]   (text) => void   what the owner sees while it works (only real counts)
 * @param {object} [p.deps]        test seams: { drive, vision }
 */
function forUser({ userId, siteId = null, links = [], onState = () => {}, deps = {} }) {
  const api = deps.drive || drive;
  const used = new Set();
  const downloads = new Map();
  let setting = null;
  let indexPromise = null;
  let announced = false;
  let visionBudget = Number.parseInt(process.env.DRIVE_VISION_BUDGET, 10) || 30;
  const say = (text) => { try { onState(text); } catch { /* progress text never fails a job */ } };

  const linked = Array.isArray(links) && links.length > 0;
  let linkFacts = null; // what reading the links found: { stats, problems, truncated }
  let linkFailure = ''; // why nothing could be read, when no link could be opened
  const mode = async () => {
    if (linked) {
      // Links that only hold documents (a PDF, a Google Doc) have nothing for the pictures: the normal picture sources then run as before.
      try { const found = await ensureIndex(); if (!found.items.length && !(found.problems || []).length && (found.stats?.documents || 0) > 0) return { active: false }; } catch { /* reported when the pictures are prepared */ }
      return { active: true, fromLinks: true };
    }
    if (!setting) setting = await api.settings(userId);
    if (!setting.useDriveMedia) return { active: false };
    if (setting.status === 'connected') return { active: true };
    return { active: true, unavailable: setting.status === 'needs-reconnect' ? 'Your Google Drive connection expired or was revoked. Reconnect Google Drive in the media settings, then generate again.' : 'Google Drive is switched on for media but is not connected. Connect Google Drive in the media settings, then generate again.' };
  };

  const ensureIndex = () => {
    if (!indexPromise) {
      say(linked ? 'Reading the Google Drive link' + (links.length === 1 ? '' : 's') + ' from your instruction…' : 'Searching your Google Drive…');
      indexPromise = (linked
        ? api.linkIndex(userId, links, { onProgress: (stats) => say(`Reading the Google Drive folder: ${stats.images + stats.videos} media file${stats.images + stats.videos === 1 ? '' : 's'} so far…`) }).then((found) => { linkFacts = found; return found; })
        : api.mediaIndex(userId)).catch((error) => { indexPromise = null; if (linked) linkFailure = String(error.message || 'The link could not be read.'); throw error; });
    }
    return indexPromise;
  };

  const looker = () => {
    if (deps.vision !== undefined) return deps.vision;
    try { const cfg = require('../ai/images/imageConfig').imageConfig(); return cfg.visionEval ? require('../ai/workers/modelClients').makeVision({ model: cfg.visionModel }) : null; } catch { return null; }
  };

  // Files the owner ticked in the Drive window ("#only=" on the link): when there are any, nothing else is used.
  const onlyIds = new Set((links || []).flatMap((link) => link.only || []));
  const allowed = (item) => !onlyIds.size || onlyIds.has(item.id);
  const pictures = (found) => found.items.filter((item) => item.kind === 'image' && !NOT_PHOTO.test(item.name) && allowed(item));
  const videos = (found) => found.items.filter((item) => item.kind === 'video' && allowed(item));

  /** Reads the Drive once and tells the owner what was found (real counts: files read, and how many fit what this website needs). */
  async function prepare({ plan = {}, entries = [], pages = [] }) {
    const found = await ensureIndex();
    if (announced) return found;
    announced = true;
    const imgs = pictures(found); const vids = videos(found);
    if (linked) {
      const st = found.stats || {};
      say(`Found ${imgs.length} picture${imgs.length === 1 ? '' : 's'}${vids.length ? ` and ${vids.length} video${vids.length === 1 ? '' : 's'}` : ''} in ${st.folders ? `${st.folders} Google Drive folder${st.folders === 1 ? '' : 's'}` : 'your Google Drive link'}${st.duplicates ? `, ${st.duplicates} duplicate${st.duplicates === 1 ? '' : 's'} skipped` : ''}${st.documents ? `, ${st.documents} document${st.documents === 1 ? '' : 's'} left for the document import` : ''}${st.other ? `, ${st.other} other file${st.other === 1 ? '' : 's'} ignored` : ''}${found.truncated ? ' (the first ones, the folder is very large)' : ''}.`);
      for (const problem of found.problems || []) say(`One Google Drive link could not be read: ${problem.message}`);
    }
    const wanted = entries.map((entry) => queryTerms({ plan, entry }));
    const relevantImages = imgs.filter((item) => wanted.some((terms) => textScore(item, terms).topic >= MIN_TOPIC())).length;
    const siteTerms = [...queryTerms({ plan, entry: { subject: 'campus introduction tour overview' } }), ...pages.flatMap((page) => queryTerms({ plan, entry: {}, page }))];
    const relevantVideos = vids.filter((item) => textScore(item, siteTerms).score >= MIN_TOPIC()).length;
    say(`Found ${relevantImages} relevant image${relevantImages === 1 ? '' : 's'} and ${relevantVideos} video${relevantVideos === 1 ? '' : 's'} in your Google Drive (${found.items.length} media files checked${found.truncated ? ', the newest ones' : ''}).`);
    return found;
  }

  async function bytesOf(file, maxBytes) {
    if (!downloads.has(file.id)) downloads.set(file.id, api.download(userId, file.id, { maxBytes, access: file.access === 'public' ? { anonymous: true } : null }).catch((error) => { downloads.delete(file.id); throw error; }));
    return downloads.get(file.id);
  }

  /** The best picture in the Drive for one slot: { buffer, width, height, alt, credit, drive } or { unavailable: reason }. */
  async function findPicture({ plan = {}, entry, taken, signal, excludeUrls = new Set() }) {
    const found = await ensureIndex();
    const terms = queryTerms({ plan, entry });
    const aspect = SIZES[entry.aspect] ? entry.aspect : '4:3';
    const hero = aspect === '16:9';
    const [width, height] = SIZES[aspect];
    const free = pictures(found).filter((item) => !used.has(item.id) && !excludeUrls.has(`drive:${item.id}`) && (!item.width || Math.min(item.width, item.height) >= 400) && (!hero || !item.width || Math.max(item.width, item.height) >= 1000));
    if (!pictures(found).length) return { unavailable: 'Your Google Drive has no supported pictures (JPEG, PNG, WebP or AVIF).' };
    const ranked = free.map((item) => ({ item, text: textScore(item, terms) })).filter((row) => row.text.topic >= MIN_TOPIC())
      .map((row) => ({ ...row, total: row.text.score + fitBonus(row.item, { aspect, hero }) }))
      .sort((a, b) => b.total - a.total || String(b.item.modifiedTime).localeCompare(String(a.item.modifiedTime)));
    // The owner's own link or ticked files: the slots are simply filled with the best pictures of it (largest, best fitting the slot), with no
    // search by name and no picture check. The web is not used for a slot a picture of the link can fill.
    const see = linked ? null : looker();
    let candidates;
    if (linked) {
      const pixels = (item) => (item.width || 0) * (item.height || 0);
      const pool = free.length ? free : pictures(found).filter((item) => !used.has(item.id) && !excludeUrls.has(`drive:${item.id}`));
      candidates = [...pool].sort((a, b) => fitBonus(b, { aspect, hero }) - fitBonus(a, { aspect, hero }) || pixels(b) - pixels(a) || String(b.modifiedTime).localeCompare(String(a.modifiedTime)))
        .slice(0, 6).map((item) => ({ item, why: 'best quality picture of your link', needsLook: false }));
    } else candidates = ranked.slice(0, 6).map((row) => ({ item: row.item, why: `matches ${row.text.hits.slice(0, 4).join(', ')}`, needsLook: false }));
    // Files with no useful name, folder or description (camera names) can only be judged by looking at them.
    if (see && candidates.length < 3) {
      const blind = free.filter((item) => !ranked.some((row) => row.item.id === item.id) && CAMERA_NAME.test(item.name) && (linked || !(item.folders || []).length) && !item.description)
        .sort((a, b) => fitBonus(b, { aspect, hero }) - fitBonus(a, { aspect, hero })).slice(0, 5);
      candidates = [...candidates, ...blind.map((item) => ({ item, why: 'looked at (its name says nothing)', needsLook: true }))];
    }
    let reason = linked ? 'none of the pictures of your Google Drive link could be used for this slot' : ranked.length ? 'none of the matching files could be used' : `no file in your Google Drive matches "${String(entry.subject || entry.alt || entry.key).slice(0, 80)}"`;
    for (const { item, why, needsLook } of candidates) {
      signal?.throwIfAborted();
      // Claimed before anything is awaited, so slots that run side by side never pick the same file.
      if (used.has(item.id)) continue;
      used.add(item.id);
      let accepted = false;
      try {
        let file;
        try { file = await bytesOf(item, PICTURE_DOWNLOAD_MAX()); }
        catch (error) { if (['REAUTH', 'NOT_CONNECTED'].includes(error.code)) return { unavailable: error.message }; reason = error.message; continue; }
        const { sniffImage } = require('../ai/remoteImageLocalizer');
        if (!sniffImage(file.buffer)) { reason = `${item.name} is not a supported picture`; continue; }
        let made;
        try { made = await require('../ai/images/processing').processImage({ buffer: file.buffer, id: `drive-${entry.key}`, target: { role: 'content', width, height, aspect: width / height, fit: 'cover', sizes: '100vw' }, format: 'jpeg' }); }
        catch (error) { reason = `${item.name} could not be prepared (${String(error.message).slice(0, 60)})`; continue; }
        if (!made.ok) { reason = `${item.name}: ${made.issues?.[0] || 'not usable'}`; continue; }
        if (see && (needsLook || visionBudget > 0)) {
          visionBudget -= 1;
          const looksRight = require('../templateSites/templateBrowserResearch').looksRight;
          if (!(await looksRight(see, entry, { buffer: made.main.buffer }, plan.identity?.name || ''))) { reason = `${item.name} does not show what this section needs`; continue; }
        } else if (needsLook) continue;
        if (taken?.sha256?.has(require('node:crypto').createHash('sha256').update(made.main.buffer).digest('hex'))) { reason = `${item.name} is already used on this website`; continue; }
        accepted = true;
        logger.info(`[DRIVE_MEDIA] ${entry.key}: ${item.name} (${why})`);
        return {
          buffer: made.main.buffer, width: made.main.width, height: made.main.height, alt: entry.alt || item.name.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' '),
          credit: { provider: 'Google Drive', creator: '', license: '', licenseUrl: '', pageUrl: '', sourceUrl: `drive:${item.id}` },
          drive: { id: item.id, name: item.name, modifiedTime: item.modifiedTime }
        };
      } finally { if (!accepted) used.delete(item.id); }
    }
    return { unavailable: reason[0] === reason[0].toUpperCase() ? reason : `${reason.charAt(0).toUpperCase()}${reason.slice(1)}` };
  }

  /** Records on the site's asset where a picture came from (the Drive file id only). */
  async function recordSource({ sha256, drive: source }) {
    if (!siteId || !source) return;
    const TemplateAsset = require('../../models/TemplateAsset');
    await TemplateAsset.updateOne({ siteId, sha256 }, { $set: { driveFileId: source.id, driveName: String(source.name || '').slice(0, 200), driveModifiedTime: source.modifiedTime || '' } }).catch(() => {});
  }

  /** The best video of the Drive for a page: MP4/WebM small enough to keep in the site, in landscape, of a sensible length. */
  async function findVideo({ plan = {}, page, minScore }) {
    const found = await ensureIndex();
    const terms = queryTerms({ plan, entry: { subject: `${page?.name || ''}${page?.route === '/' ? ' introduction tour overview campus' : ''}`, page: page?.route || '' }, page });
    const threshold = minScore ?? Math.max(MIN_TOPIC(), 1);
    const ranked = videos(found).filter((item) => !used.has(item.id) && item.size && item.size <= VIDEO_MAX() && (!item.width || item.width >= item.height) && (!item.durationSeconds || item.durationSeconds <= 240))
      .map((item) => {
        const text = textScore(item, terms);
        const seconds = item.durationSeconds || 0;
        return { item, text, total: text.score + (item.width >= 1280 ? 0.3 : 0) + (seconds >= 5 && seconds <= 90 ? 0.3 : 0) };
      }).filter((row) => row.text.topic >= threshold).sort((a, b) => b.total - a.total);
    return ranked[0]?.item || null;
  }

  /**
   * Puts the best matching Drive video behind the first section of up to three pages (the home page first). A page with no suitable
   * video keeps its picture. Returns { placed: [{ page, file }], notes: [] }.
   */
  async function placeVideos({ user, site, pages = [], plan = {}, signal }) {
    const found = await ensureIndex();
    const placed = []; const notes = [];
    if (!videos(found).length) return { placed, notes };
    const uploads = require('../templateSites/templateUploadService');
    const store = require('../templateSites/siteFileStore');
    const { changeFiles, extractSections } = require('../templateSites/templatePageService');
    const background = require('../templateSites/templateSectionBackground');
    const ordered = [...pages].sort((a, b) => (a.route === '/' ? -1 : b.route === '/' ? 1 : (a.order ?? 0) - (b.order ?? 0)));
    for (const page of ordered) {
      if (placed.length >= 3) break;
      signal?.throwIfAborted();
      const item = await findVideo({ plan, page });
      if (!item) continue;
      try {
        const { buffer } = await bytesOf(item, VIDEO_MAX());
        const { photo } = await uploads.addUpload({ user, siteId: site._id, buffer, originalName: item.name, pageId: page._id });
        await recordSource({ sha256: (await require('../../models/TemplateAsset').findById(photo.id).select('sha256').lean())?.sha256, drive: { id: item.id, name: item.name, modifiedTime: item.modifiedTime } });
        const { files } = await store.readSite(site);
        const source = files.find((file) => file.path === page.componentPath)?.content || '';
        const section = extractSections(source, { withRanges: true }).find((entry) => entry.kind === 'section') || extractSections(source)[0];
        if (!section) { notes.push(`The video "${item.name}" was imported, but the ${page.name} page has no section to put it behind. It is in your library.`); continue; }
        const layer = background.layerFor([{ kind: 'video', path: photo.path, overlay: 'dark' }]);
        const change = await changeFiles(site, (current) => background.applyBackground(current, page, section.id, layer));
        if (!change.changed.length) continue;
        used.add(item.id);
        placed.push({ page: page.name, route: page.route, file: item.name, section: change.extra?.name || section.name });
      } catch (error) {
        if (signal?.aborted) throw error;
        logger.warn(`[DRIVE_MEDIA] The video "${item.name}" was not placed on ${page.name}: ${error.message}`);
        notes.push(`The video "${item.name}" could not be used on the ${page.name} page: ${String(error.message).slice(0, 160)}`);
      }
    }
    return { placed, notes };
  }

  /** The real numbers of this job's links: files read, pictures taken for the website, links that could not be read. null without links. */
  function summary() {
    if (linked && !linkFacts && linkFailure) return { failure: linkFailure, links: links.length, images: 0, videos: 0, folders: 0, duplicates: 0, other: 0, used: 0, truncated: false, problems: [] };
    if (!linked || !linkFacts) return null;
    const st = linkFacts.stats || {};
    return { links: links.length, images: st.images || 0, videos: st.videos || 0, folders: st.folders || 0, duplicates: st.duplicates || 0, documents: st.documents || 0, other: st.other || 0, used: used.size, truncated: Boolean(linkFacts.truncated), problems: linkFacts.problems || [] };
  }

  return { mode, prepare, findPicture, findVideo, placeVideos, recordSource, say, ensureIndex, used, summary, linked };
}

module.exports = { forUser, queryTerms, textScore, fitBonus, tokens, SIZES };
