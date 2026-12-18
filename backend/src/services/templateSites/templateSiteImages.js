/**
 * The pictures of a generated website: for each picture in the website plan, a real photograph found on the web (checked by a vision
 * model), or else one made by the image model, stored in the site as public/images/gen-<key>.jpg. Every picture is saved the moment it exists (so an interrupted run keeps what it paid for), billed once,
 * and never blocks the website: a picture that cannot be made (no credits, provider error) leaves its page on a neutral photo slot.
 */
const AIUsage = require('../../models/AIUsage');
const imageGen = require('./templateImageGenerator');
const photoSearch = require('./templatePhotoSearch');
const billing = require('../billing/usageService');
const logger = require('../../utils/logger');

const FATAL = ['PROVIDER_CREDITS', 'PROVIDER_AUTH', 'DISABLED'];
const pathFor = (key) => `/images/gen-${key}.jpg`;

/**
 * @param {object} p
 * @param {object} p.plan      the website plan (plan.images is the list to make; entries already `ready` are kept)
 * @param {function} p.persist async ({ file, entry }) => void   saves one finished picture into the site
 * @param {function} p.progress async (entries) => void          records the picture list on the plan after every picture
 * Returns { images, ready, failed, skipped, notes }.
 */
async function generateSiteImages({ userId, projectId, plan, deps = {}, signal, persist, progress, siteFiles = [] }) {
  const images = (plan.images || []).map((entry) => ({ ...entry }));
  const notes = [];
  const enabled = imageGen.isEnabled(deps);
  const credits = imageGen.creditsPerImage();
  const charge = !deps.skipCreditCheck;
  // A real photograph is looked for first (the browser research's own photographs of the organisation, then the photo search); only when none fits is one generated. Tests that stub the image model also stub (or skip) this.
  // "Use Google Drive Media": the pictures come only from the user's Drive. No web search, no stock photo, no generated picture replaces them.
  const driveMode = deps.driveMedia ? await deps.driveMedia.mode() : { active: false };
  const drive = driveMode.active ? deps.driveMedia : null;
  if (drive && !driveMode.unavailable) await drive.prepare({ plan, entries: images, pages: deps.pages || [] }).catch((error) => { driveMode.unavailable = error.message; });
  const searchPhoto = drive ? null : deps.searchPhoto !== undefined ? deps.searchPhoto : (deps.requestImage !== undefined ? null : require('./templateBrowserResearch').findPhoto);
  // Every picture the site already has (and every one made in this run) is known, so no new picture repeats one of them.
  const known = await knownPictures(siteFiles, images);
  const taken = { sha256: new Set(known.map((item) => item.sha256).filter(Boolean)), hashes: known.map((item) => item.hash).filter(Boolean) };
  const rejectedSources = new Set();
  let stop = null;
  // Credits with a queue: pictures being made at the same time are reserved, and the checks run one at a time, so a queue never spends
  // more than the account has (three workers could otherwise all pass the same "enough for one more" check).
  let reserved = 0;
  let lock = Promise.resolve();
  const exclusive = (fn) => { const run = lock.then(fn); lock = run.catch(() => {}); return run; };
  const reserve = () => exclusive(async () => { await billing.assertCanSpendCredits(userId, credits * (reserved + 1), { projectId }); reserved += 1; });
  const release = () => { reserved = Math.max(0, reserved - 1); };
  const save = async (entry, picture, origin) => {
    const file = { path: `public${pathFor(entry.key)}`, content: picture.buffer.toString('base64'), language: 'binary', encoding: 'base64' };
    await persist({ file, entry, made: picture });
    if (picture.drive) await drive?.recordSource({ sha256: require('node:crypto').createHash('sha256').update(picture.buffer).digest('hex'), drive: picture.drive });
    entry.status = 'ready'; entry.path = pathFor(entry.key); entry.error = null; entry.width = picture.width; entry.height = picture.height; entry.origin = origin;
    const print = await fingerprint(picture.buffer);
    known.push({ ...print, id: pathFor(entry.key), subject: entry.subject, url: picture.credit?.sourceUrl || null });
    if (print.hash) taken.hashes.push(print.hash);
    if (picture.credit?.sourceUrl) rejectedSources.add(picture.credit.sourceUrl);
  };
  // A QUEUE: every picture asked for is made (no cap of a few), a few at a time (IMAGE_QUEUE_CONCURRENCY), each saved the moment it exists,
  // with the progress reported after each one. A picture that fails takes nothing else down with it.
  const work = async (entry) => {
    if (entry.status === 'ready') return;
    signal?.throwIfAborted();
    if (drive) {
      if (driveMode.unavailable) { entry.status = 'missing'; entry.error = driveMode.unavailable; entry.driveMiss = true; entry.diagnostics = { reason: driveMode.unavailable }; await progress?.(images, entry); return; }
      let reason = 'no suitable file was found in your Google Drive';
      for (let attempt = 0; attempt < DUPLICATE_RETRIES; attempt += 1) {
        let found;
        try { found = await drive.findPicture({ plan, entry, taken, signal, excludeUrls: rejectedSources }); if (attempt && found?.unavailable) found.unavailable = `the best matching file repeats a picture the website already has (${found.unavailable})`; }
        catch (error) {
          if (signal?.aborted || error?.name === 'AbortError') throw error;
          reason = error.message; logger.warn(`Google Drive search for picture ${entry.key} failed: ${error.message}`); break;
        }
        if (found?.unavailable) { reason = found.unavailable; break; }
        const twin = await duplicateOf(found, entry, known);
        if (twin) { logger.info(`The Drive picture for ${entry.key} repeats ${twin.of} (${twin.detail}); looking for another one.`); rejectedSources.add(found.credit.sourceUrl); const { hash } = await fingerprint(found.buffer); if (hash) taken.hashes.push(hash); continue; }
        try { await save(entry, found, 'drive'); entry.credit = found.credit; } catch (error) { if (signal?.aborted) throw error; reason = `the picture could not be saved: ${error.message}`; }
        break;
      }
      if (entry.status !== 'ready') { entry.status = 'missing'; entry.driveMiss = true; entry.error = reason; entry.diagnostics = { reason }; }
      await progress?.(images, entry);
      return;
    }
    if (searchPhoto) {
      // Self-healing: a found photo that repeats a picture of the site is refused and the search runs again, skipping it.
      for (let attempt = 0; attempt < DUPLICATE_RETRIES; attempt += 1) {
        let found = null;
        try {
          found = await require('../../utils/aiContext').run({ userId, projectId, feature: 'Site pictures' }, () => searchPhoto({ plan, entry, taken, signal, deps, excludeUrls: rejectedSources }));
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError') throw error;
          logger.warn(`Photo search for picture ${entry.key} failed: ${error.message}`);
        }
        if (!found) break;
        const twin = await duplicateOf(found, entry, known);
        if (twin) {
          if (found.credit?.sourceUrl) rejectedSources.add(found.credit.sourceUrl);
          const { hash } = await fingerprint(found.buffer);
          if (hash) taken.hashes.push(hash);
          logger.info(`The photo found for ${entry.key} repeats ${twin.of} (${twin.detail}); looking for another one.`);
          continue;
        }
        try {
          await save(entry, found, 'web');
          entry.credit = found.credit;
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError') throw error;
          logger.warn(`The photo found for ${entry.key} could not be saved; it will be generated instead: ${error.message}`);
        }
        break;
      }
      if (entry.status === 'ready') { await progress?.(images, entry); return; }
    }
    // When the browser research finds no real photograph for a slot, the image model makes one (no empty slot, no placeholder).
    // TEMPLATE_AI_IMAGES_FOR_ORGS=false keeps a real organisation's slots empty instead.
    if (String(process.env.TEMPLATE_AI_IMAGES_FOR_ORGS || 'true').toLowerCase() === 'false' && deps.requestImage === undefined && require('./templateBrowserResearch').realOrganisationOf(plan, deps)) {
      entry.status = 'missing'; entry.error = entry.diagnostics?.reason || 'No real photograph of the organisation fits this picture (generated pictures are not used for a real organisation).';
      await progress?.(images, entry); return;
    }
    if (!enabled) { entry.status = 'skipped'; entry.error = 'No suitable photo was found and picture generation is not available.'; return; }
    if (stop) { entry.status = 'skipped'; entry.error = stop; return; }
    try {
      // Self-healing: a generated picture that looks like one the site already has is made again from another viewpoint.
      for (let attempt = 0; attempt < DUPLICATE_RETRIES; attempt += 1) {
        if (charge) {
          if (stop) { entry.status = 'skipped'; entry.error = stop; break; }
          try { await reserve(); }
          catch (error) { stop = error.message; entry.status = 'skipped'; entry.error = stop; notes.push(`Pictures were skipped: ${stop}`); break; }
        }
        const subject = attempt ? `${entry.subject}. Show it from a clearly different viewpoint, setting and composition than the site's other pictures (${known.filter((item) => item.subject).slice(-4).map((item) => item.subject).join('; ').slice(0, 300)})` : entry.subject;
        // Logged (model, tokens, cost) where the request goes out, for this user and project, charged or not.
        let made;
        try { made = await require('../../utils/aiContext').run({ userId, projectId, feature: 'Site pictures' }, () => imageGen.generateImage({ plan, subject, aspect: entry.aspect, signal, deps })); }
        catch (error) { if (charge) release(); throw error; }
        if (charge) {
          try {
            await AIUsage.create({ userId, projectId, model: made.model, provider: 'openrouter', inputTokens: made.usage.promptTokens, outputTokens: made.usage.completionTokens, totalTokens: 0, cost: made.usage.cost, usageSource: 'reported' });
            await billing.chargeFixedCredits(userId, credits, { projectId });
          } catch (error) { logger.error(`Could not bill picture ${entry.key}: ${error.message}`); }
          finally { release(); }
        }
        const twin = await duplicateOf(made, entry, known, { generated: true });
        if (twin && attempt < DUPLICATE_RETRIES - 1) { logger.info(`The picture made for ${entry.key} repeats ${twin.of} (${twin.detail}); making it again.`); continue; }
        if (twin) {
          // Still the same picture after every try: no repeat is placed; the page gets the neutral placeholder and the owner is told.
          entry.status = 'failed'; entry.error = `Every picture made looked the same as another picture of the site (${twin.of}).`;
          logger.warn(`Picture ${entry.key}: ${entry.error}`);
          break;
        }
        await save(entry, made, 'generated');
        break;
      }
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      entry.status = 'failed'; entry.error = String(error.message || error).slice(0, 200);
      logger.warn(`Picture ${entry.key} was not made (${error.code || 'error'}): ${entry.error}`);
      if (FATAL.includes(error.code)) { stop = error.message; notes.push(`Pictures stopped: ${error.message}`); }
    }
    await progress?.(images, entry);
  };
  await runQueue(images, work, deps.imageConcurrency || QUEUE_CONCURRENCY(), signal);
  await progress?.(images);
  const count = (state) => images.filter((entry) => entry.status === state).length;
  return { images, ready: count('ready'), failed: count('failed'), skipped: count('skipped'), missing: count('missing'), notes };
}

const QUEUE_CONCURRENCY = () => Math.max(1, Math.min(6, Number.parseInt(process.env.IMAGE_QUEUE_CONCURRENCY, 10) || 3));

/** Runs the queue in order, `size` at a time; the first abort stops it (pictures already made stay saved). */
async function runQueue(items, worker, size, signal) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      signal?.throwIfAborted();
      const item = items[next];
      next += 1;
      await worker(item);
    }
  }));
}

const DUPLICATE_RETRIES = Math.max(1, Number.parseInt(process.env.IMAGE_DUPLICATE_RETRIES, 10) || 3);
const RASTER = /^public\/.+\.(?:jpe?g|png|webp|avif)$/i;

/** sha-256 and perceptual hash of a picture (the same picture resized or recompressed has nearly the same perceptual hash). */
async function fingerprint(buffer) {
  const { averageHash } = require('../ai/images/imageVerification');
  return { sha256: require('node:crypto').createHash('sha256').update(buffer).digest('hex'), hash: await averageHash(buffer).catch(() => '') };
}

/** The pictures the site already has: its raster files, with what the plan says each one shows. Unreadable files are skipped. */
async function knownPictures(files = [], entries = []) {
  const subjects = new Map(entries.filter((entry) => entry.path).map((entry) => [`public${entry.path}`, entry.subject]));
  const out = [];
  for (const file of files.filter((item) => RASTER.test(item.path || '') && item.content).slice(-80)) {
    try {
      const body = Buffer.from(file.content, file.encoding === 'base64' || file.language === 'binary' ? 'base64' : 'utf8');
      out.push({ id: file.path.replace(/^public/, ''), subject: subjects.get(file.path) || '', ...(await fingerprint(body)) });
    } catch { /* a picture that cannot be read cannot be repeated either */ }
  }
  return out;
}

/** The site picture this new picture repeats ({ of, kind, detail }), or null. */
async function duplicateOf(picture, entry, known, { generated = false } = {}) {
  const { findDuplicate } = require('../ai/images/imageDuplicateDetector');
  const own = `/images/gen-${entry.key}.jpg`;
  const result = findDuplicate({ ...(await fingerprint(picture.buffer)), subject: entry.subject, url: picture.credit?.sourceUrl || null }, known.filter((item) => item.id !== own));
  // A generated picture is made fresh for its own subject: only the same picture (identical, or the same image resized) is a repeat. The
  // looser "same subject that looks alike" test is for photos found on the web (one photo behind two addresses); for generated pictures it
  // turned two different classroom scenes into "duplicates" (found live: Biochemistry refused as a copy of Anatomy).
  if (result.duplicate && generated && result.kind === 'semantic') return null;
  return result.duplicate ? result : null;
}

/**
 * After the pages are written: every picture that was made really exists as a readable image, and is really on its page. Returns the
 * problems as [{ key, route, message, broken }] (broken: the file itself is missing or unreadable). Nothing is regenerated here.
 */
async function checkPictures({ plan, files, pages }) {
  const sharp = require('sharp');
  const pageDistinctness = require('../ai/pageDistinctness');
  const byPath = new Map(files.map((file) => [file.path, file]));
  const problems = [];
  for (const entry of (plan?.images || []).filter((item) => item.status === 'ready')) {
    const file = byPath.get(`public${pathFor(entry.key)}`);
    let broken = null;
    if (!file) broken = 'The picture file is missing from the site.';
    else {
      try {
        const body = file.content ? Buffer.from(file.content, 'base64') : null;
        const meta = body ? await sharp(body).metadata() : null;
        if (meta && (!meta.width || !meta.height || Math.min(meta.width, meta.height) < 256)) broken = 'The picture file is not a usable image.';
      } catch { broken = 'The picture file could not be read as an image.'; }
    }
    const page = entry.page ? pages.find((item) => item.route === entry.page) : null;
    if (broken) { problems.push({ key: entry.key, route: entry.page, message: `${broken} (${entry.subject.slice(0, 50)})`, broken: true }); continue; }
    if (page && !pageDistinctness.pageSource(page.componentPath, byPath, 2).includes(entry.path)) problems.push({ key: entry.key, route: entry.page, message: `The picture made for this page (${entry.subject.slice(0, 50)}) is not placed on it.`, broken: false });
  }
  return problems;
}

/** What a page may use: the pictures planned for it (and nothing planned for another page). */
const picturesForPage = (plan, route) => (plan?.images || []).filter((entry) => entry.status === 'ready' && entry.page === route);
/** Pictures for sample cards (lists of programs, services...) used by the data files. */
const cardPictures = (plan) => (plan?.images || []).filter((entry) => entry.status === 'ready' && entry.page === null);

module.exports = { __fingerprint: (buffer) => fingerprint(buffer), checkPictures, generateSiteImages, knownPictures, duplicateOf, picturesForPage, cardPictures, pathFor };
