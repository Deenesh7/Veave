'use strict';

// Hidden assets and asset-reference preservation for deterministic cloning (WP1.4). Runs ONLY when CLONE_CAPTURE_DETAIL is on; the
// legacy asset pipeline (capture.assets, assetQueue, tokens __VEAVE_CLONE_ASSET_n__, assetDiscovery) is not changed in any way.
//
//   page.deterministic.assetReferences   asset references the legacy pass does not record, read from the page when it is read:
//                                        images and CSS backgrounds of elements that are NOT visible (other tabs, carousel slides,
//                                        collapsed panels, lazy data-* attributes), video posters, audio and video sources, external
//                                        SVG sprite references (file.svg#id, recorded with the file and the fragment), and preloaded
//                                        images, fonts and media. Read-only in the page.
//   capture.deterministic.extraAssets    for the whole site:
//     references   every such URL once: the pages and kinds that use it and its status: 'legacy' (the legacy pipeline already has it,
//                  with its token), 'legacy-same-bytes' (downloaded, the same bytes as a legacy asset, which is used), 'downloaded'
//                  (an extra asset, with its own token) or 'unavailable' (with the reason). Nothing is left out silently.
//     assets       the downloaded extra assets, localized like legacy assets but with their OWN token range
//                  (__VEAVE_CLONE_EXTRA_ASSET_n__) and their own folder (public/assets/extra/...), so legacy tokens never move
//     legacy       the full legacy missing-reference list and the full list of assets the legacy budget dropped (assetDiscovery
//                  keeps only the first 250 and 100)
//     responses    which pages requested each image, font and media response (the legacy response listener does not record it)
//
// Every download goes through the crawler's validator on every redirect hop (public addresses only), with a per-file size limit, a
// site byte budget and a time budget, all from the central config. Bytes are checked against the file signature of their type.
// Nothing is logged.

const { createHash } = require('node:crypto');
const path = require('node:path').posix;
const { MIME_TYPES } = require('../assetLocalizationService');

const TOKEN_PREFIX = '__VEAVE_CLONE_EXTRA_ASSET_';
const RESPONSE_TYPES = new Set(['image', 'font', 'media']);

// Types an extra asset may have: the legacy image, font, video and Lottie types, plus audio (the legacy pipeline never downloads audio).
const AUDIO_TYPES = {
  'audio/mpeg': { extension: 'mp3', signature: (body) => body.subarray(0, 3).toString('ascii') === 'ID3' || (body[0] === 0xff && (body[1] & 0xe0) === 0xe0) },
  'audio/ogg': { extension: 'ogg', signature: (body) => body.subarray(0, 4).toString('ascii') === 'OggS' },
  'audio/wav': { extension: 'wav', signature: (body) => body.subarray(0, 4).toString('ascii') === 'RIFF' && body.subarray(8, 12).toString('ascii') === 'WAVE' },
  'audio/flac': { extension: 'flac', signature: (body) => body.subarray(0, 4).toString('ascii') === 'fLaC' },
  'audio/aac': { extension: 'aac', signature: (body) => body[0] === 0xff && (body[1] & 0xf6) === 0xf0 },
  'audio/mp4': { extension: 'm4a', signature: (body) => body.length > 12 && body.subarray(4, 8).toString('ascii') === 'ftyp' },
  'audio/webm': { extension: 'weba', signature: (body) => body.length > 4 && body[0] === 0x1a && body[1] === 0x45 && body[2] === 0xdf && body[3] === 0xa3 }
};
const TYPES = { ...MIME_TYPES, ...AUDIO_TYPES };
const TYPE_ALIASES = { 'image/jpg': 'image/jpeg', 'audio/mp3': 'audio/mpeg', 'audio/x-wav': 'audio/wav', 'audio/wave': 'audio/wav', 'audio/vnd.wave': 'audio/wav', 'audio/x-flac': 'audio/flac', 'audio/x-m4a': 'audio/mp4', 'audio/m4a': 'audio/mp4', 'application/ogg': 'audio/ogg' };
const TYPE_BY_EXTENSION = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml', avif: 'image/avif', ico: 'image/x-icon',
  woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf', mp4: 'video/mp4', webm: 'video/webm', json: 'application/json',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac', aac: 'audio/aac', m4a: 'audio/mp4', weba: 'audio/webm'
};

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

/** Runs in the page: references the legacy pass does not record. Read-only. */
function readExtraReferencesInPage({ maxReferences }) {
  const visible = (element) => {
    if (!(element instanceof Element)) return false;
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
  };
  const cssPath = (element) => {
    const parts = [];
    let node = element;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      if (node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) { parts.unshift(`#${CSS.escape(node.id)}`); break; }
      let index = 1;
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) if (sibling.localName === node.localName) index += 1;
      parts.unshift(`${node.localName}:nth-of-type(${index})`);
      node = node.parentElement;
    }
    return parts.join(' > ');
  };
  const references = [];
  const seen = new Set();
  let dropped = 0;
  const add = (element, value, kind, source, hidden, extra = {}) => {
    const raw = String(value || '').trim();
    if (!raw) return;
    let url;
    try { url = new URL(raw, document.baseURI).href; } catch { return; }
    const record = { url, kind, source, hidden, tag: element.localName, selector: cssPath(element), ...extra };
    if (url.startsWith('data:')) {
      const match = url.match(/^data:([^;,]+)?((?:;[^;,]+)*),/);
      record.url = null;
      record.dataUrl = { mimeType: match?.[1] || null, chars: url.length };
    }
    if (kind === 'svg-sprite' && record.url) {
      const hash = record.url.indexOf('#');
      if (hash >= 0) { record.fragment = decodeURIComponent(record.url.slice(hash + 1)); record.url = record.url.slice(0, hash); }
    }
    // One record per URL, kind and element (the first attribute that names it is the source: src and currentSrc are usually equal).
    const identity = [record.url || `data:${record.dataUrl.chars}`, kind, record.selector, record.fragment || ''].join('|');
    if (seen.has(identity)) return;
    seen.add(identity);
    if (references.length >= maxReferences) { dropped += 1; return; }
    references.push(record);
  };
  const srcsetUrls = (value) => String(value || '').split(',').map((item) => item.trim().split(/\s+/)[0]).filter(Boolean);
  // Images of elements that are not visible (the legacy pass reads visible images only).
  for (const img of document.images) {
    if (visible(img)) continue;
    for (const name of ['src', 'data-src', 'data-lazy-src', 'data-original']) add(img, img.getAttribute(name), 'image', name, true);
    if (img.currentSrc) add(img, img.currentSrc, 'image', 'currentSrc', true);
    for (const name of ['srcset', 'data-srcset']) srcsetUrls(img.getAttribute(name)).forEach((url) => add(img, url, 'image', name, true));
    for (const source of img.closest('picture')?.querySelectorAll('source') || []) {
      for (const name of ['srcset', 'data-srcset']) srcsetUrls(source.getAttribute(name)).forEach((url) => add(source, url, 'image', `picture-${name}`, true, { media: source.getAttribute('media') || null, type: source.getAttribute('type') || null }));
    }
  }
  // CSS backgrounds of elements that are not visible, and lazy background attributes anywhere.
  for (const element of document.querySelectorAll('body *')) {
    const hidden = !visible(element);
    if (hidden) {
      for (const match of String(getComputedStyle(element).backgroundImage || '').matchAll(/url\(["']?([^"')]+)["']?\)/gi)) add(element, match[1], 'background', 'css-background', true);
    }
    for (const name of ['data-bg', 'data-background', 'data-background-image', 'data-bg-src']) {
      const value = element.getAttribute(name);
      if (value) add(element, (value.match(/url\(["']?([^"')]+)["']?\)/i) || [null, value])[1], 'background', name, hidden);
    }
  }
  // Video posters and sources, audio sources (recorded whether visible or not: the legacy pass downloads none of them).
  for (const video of document.querySelectorAll('video')) {
    const hidden = !visible(video);
    add(video, video.getAttribute('poster'), 'poster', 'poster', hidden);
    add(video, video.getAttribute('src'), 'video', 'src', hidden);
    for (const source of video.querySelectorAll('source')) add(source, source.getAttribute('src'), 'video', 'source', hidden, { type: source.getAttribute('type') || null, media: source.getAttribute('media') || null });
  }
  for (const audio of document.querySelectorAll('audio')) {
    const hidden = !visible(audio);
    add(audio, audio.getAttribute('src'), 'audio', 'src', hidden);
    for (const source of audio.querySelectorAll('source')) add(source, source.getAttribute('src'), 'audio', 'source', hidden, { type: source.getAttribute('type') || null });
  }
  // External SVG sprites: <use href="icons.svg#name"> (the legacy pass treats file.svg#id as a fragment and skips it).
  for (const use of document.querySelectorAll('use')) {
    const value = use.getAttribute('href') || use.getAttribute('xlink:href') || use.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
    if (value && !value.trim().startsWith('#')) add(use, value, 'svg-sprite', 'use', !visible(use.closest('svg') || use));
  }
  // Preloaded images, fonts and media.
  for (const link of document.querySelectorAll('link[rel~="preload"][as],link[rel~="prefetch"][as]')) {
    const as = String(link.getAttribute('as') || '').toLowerCase();
    if (!['image', 'font', 'audio', 'video'].includes(as)) continue;
    add(link, link.getAttribute('href'), 'preload', `preload-${as}`, true, { as });
    srcsetUrls(link.getAttribute('imagesrcset')).forEach((url) => add(link, url, 'preload', 'preload-imagesrcset', true, { as }));
  }
  return { version: 1, references, dropped };
}

/** The type of a downloaded body: declared content type, else extension; null when it is not an accepted type. */
function acceptedType(contentType, url) {
  let declared = String(contentType || '').split(';')[0].trim().toLowerCase();
  declared = TYPE_ALIASES[declared] || declared;
  if (TYPES[declared]) return declared;
  let extension = null;
  try { extension = (new URL(url).pathname.match(/\.(\w{2,5})$/) || [])[1]?.toLowerCase() || null; } catch { /* not a URL */ }
  return (extension && TYPE_BY_EXTENSION[extension]) || null;
}

function categoryOf(mimeType, kinds) {
  if (/^audio\//.test(mimeType)) return 'audio';
  if (/^video\//.test(mimeType)) return 'video';
  if (mimeType === 'application/json') return 'animations';
  if (/^font\//.test(mimeType)) return 'fonts';
  if (kinds.includes('svg-sprite')) return 'sprites';
  return 'images';
}

function slug(value) {
  let text = String(value || '');
  try { text = decodeURIComponent(text); } catch { /* keep raw */ }
  return text.replace(/\.[a-z0-9]+$/i, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 48) || 'asset';
}

/**
 * Downloads one URL through the validator on every hop. Resolves { body, mimeType, finalUrl } or { reason }. Never throws (except abort).
 */
async function fetchOne(requester, url, { validate, referer, maxFileBytes, deadline, signal }) {
  let current = url;
  for (let hop = 0; hop < 5; hop += 1) {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) return { reason: 'time-budget' };
    try { await validate(current); } catch { return { reason: 'not-public' }; }
    let response;
    try {
      response = await requester.get(current, { maxRedirects: 0, timeout: Math.max(1000, Math.min(20000, deadline - Date.now())), failOnStatusCode: false, headers: referer ? { referer } : {} });
    } catch {
      signal?.throwIfAborted();
      return { reason: Date.now() >= deadline ? 'time-budget' : 'request-failed' };
    }
    const status = response.status();
    const headers = response.headers();
    if (status >= 300 && status < 400 && headers.location) {
      try { current = new URL(headers.location, current).href; } catch { return { reason: 'bad-redirect' }; }
      continue;
    }
    if (status !== 200) return { reason: `http-${status}` };
    const declaredLength = Number(headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > maxFileBytes) return { reason: 'too-large', bytes: declaredLength };
    let body;
    try { body = await response.body(); } catch { return { reason: 'request-failed' }; }
    if (!body.length) return { reason: 'empty' };
    if (body.length > maxFileBytes) return { reason: 'too-large', bytes: body.length };
    const mimeType = acceptedType(headers['content-type'], current);
    if (!mimeType) return { reason: 'type-not-accepted', contentType: String(headers['content-type'] || '').slice(0, 100) || null };
    if (!TYPES[mimeType].signature(body)) return { reason: 'signature-mismatch', mimeType };
    return { body, mimeType, finalUrl: current };
  }
  return { reason: 'too-many-redirects' };
}

/**
 * One collector per capture; null when detail capture is off (then nothing here runs).
 * `settings` defaults to aiConfig.cloneCaptureSettings().
 */
function createCollector({ settings = require('../../../config/aiConfig').cloneCaptureSettings() } = {}) {
  if (!settings?.detail) return null;
  const limits = settings.assets;
  const responses = new Map();
  let responsesDropped = 0;

  /** Records which page requested each image, font and media response. Call once per browser page. */
  function observe(page) {
    page.on('response', (response) => {
      try {
        const url = response.url();
        if (!/^https?:/i.test(url)) return;
        const resourceType = response.request().resourceType();
        if (!RESPONSE_TYPES.has(resourceType)) return;
        let route = null;
        try { const pageUrl = new URL(page.url()); route = `${pageUrl.pathname}${pageUrl.search}`; } catch { /* about:blank */ }
        let entry = responses.get(url);
        if (!entry) {
          if (responses.size >= limits.maxResponses) { responsesDropped += 1; return; }
          entry = { url, resourceType, status: response.status(), routes: new Set() };
          responses.set(url, entry);
        }
        if (route) entry.routes.add(route);
      } catch { /* a response from a closed page */ }
    });
    return page;
  }

  /** Per page, when the page is read: the references the legacy pass does not record. Returns page.deterministic.assetReferences. */
  function collectPage(page) {
    return page.evaluate(readExtraReferencesInPage, { maxReferences: limits.maxReferences });
  }

  /**
   * After the legacy capture is assembled: resolves every extra reference against the legacy assets, downloads the rest and sets
   * capture.deterministic.extraAssets. `legacy` is { missingReferences, budgetDropped } (the full legacy lists).
   * `requester` is a Playwright APIRequestContext of the capture's guarded context; `validate(url)` throws for a URL that may not be
   * requested. `isTracking(url)` marks analytics URLs, which are not downloaded.
   */
  async function finalize(capture, { requester, validate, referer, signal, isTracking = () => false, legacy = {} } = {}) {
    const started = Date.now();
    const legacyByUrl = new Map();
    const legacyByHash = new Map();
    for (const asset of capture.assets || []) {
      if (!asset?.token) continue;
      for (const url of asset.sourceUrls || [asset.url]) if (url && !legacyByUrl.has(url)) legacyByUrl.set(url, asset);
      if (asset.hash && !legacyByHash.has(asset.hash)) legacyByHash.set(asset.hash, asset);
    }

    // Every referenced URL once, in page order then reference order (this order decides tokens, so they never depend on timing).
    const byUrl = new Map();
    let inlineDataUrls = 0;
    let referencesDropped = 0;
    for (const page of capture.pages || []) {
      const record = page?.deterministic?.assetReferences;
      if (!record?.references) continue;
      referencesDropped += record.dropped || 0;
      for (const reference of record.references) {
        if (!reference.url) { inlineDataUrls += 1; continue; }
        let entry = byUrl.get(reference.url);
        if (!entry) { entry = { url: reference.url, kinds: new Set(), pages: new Set(), fragments: new Set(), hidden: false, visible: false }; byUrl.set(reference.url, entry); }
        entry.kinds.add(reference.kind);
        if (page.path) entry.pages.add(page.path);
        if (reference.fragment) entry.fragments.add(reference.fragment);
        if (reference.hidden) entry.hidden = true; else entry.visible = true;
      }
    }

    const entries = [...byUrl.values()];
    const toFetch = [];
    for (const entry of entries) {
      const known = legacyByUrl.get(entry.url);
      if (known) { entry.status = 'legacy'; entry.token = known.token; entry.publicPath = known.publicPath; continue; }
      if (!/^https?:\/\//i.test(entry.url)) { entry.status = 'unavailable'; entry.reason = 'unsupported-scheme'; continue; }
      if (isTracking(entry.url)) { entry.status = 'unavailable'; entry.reason = 'tracking'; continue; }
      toFetch.push(entry);
    }

    const deadline = started + limits.fetchMs;
    const results = new Map();
    let next = 0;
    const concurrency = Math.min(6, toFetch.length);
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next < toFetch.length) {
        const entry = toFetch[next++];
        signal?.throwIfAborted();
        results.set(entry, Date.now() >= deadline ? { reason: 'time-budget' } : await fetchOne(requester, entry.url, { validate, referer, maxFileBytes: limits.maxFileBytes, deadline, signal }));
      }
    }));

    // Localize in reference order, within the site byte budget.
    const assets = [];
    const extraByHash = new Map();
    let usedBytes = 0;
    for (const entry of toFetch) {
      const result = results.get(entry) || { reason: 'time-budget' };
      if (!result.body) { entry.status = 'unavailable'; entry.reason = result.reason; if (result.bytes) entry.bytes = result.bytes; if (result.contentType) entry.contentType = result.contentType; continue; }
      const hash = sha256(result.body);
      const sameAsLegacy = legacyByHash.get(hash);
      if (sameAsLegacy) { entry.status = 'legacy-same-bytes'; entry.token = sameAsLegacy.token; entry.publicPath = sameAsLegacy.publicPath; continue; }
      const existing = extraByHash.get(hash);
      if (existing) {
        existing.sourceUrls.push(entry.url);
        existing.pages = [...new Set([...existing.pages, ...entry.pages])].sort();
        existing.kinds = [...new Set([...existing.kinds, ...entry.kinds])].sort();
        entry.status = 'downloaded'; entry.token = existing.token; entry.publicPath = existing.publicPath;
        continue;
      }
      if (usedBytes + result.body.length > limits.maxBytes) { entry.status = 'unavailable'; entry.reason = 'site-budget'; entry.bytes = result.body.length; continue; }
      usedBytes += result.body.length;
      const kinds = [...entry.kinds].sort();
      let basename = 'asset';
      try { basename = path.basename(new URL(entry.url).pathname); } catch { /* keep */ }
      const { extension } = TYPES[result.mimeType];
      const localPath = `public/assets/extra/${categoryOf(result.mimeType, kinds)}/${slug(basename)}-${hash.slice(0, 10)}.${extension}`;
      const asset = {
        token: `${TOKEN_PREFIX}${assets.length}__`,
        url: entry.url,
        finalUrl: result.finalUrl,
        sourceUrls: [entry.url],
        mimeType: result.mimeType,
        bytes: result.body.length,
        hash,
        localPath,
        publicPath: `/${localPath.slice('public/'.length)}`,
        kinds,
        pages: [...entry.pages].sort(),
        content: result.body.toString('base64'),
        encoding: 'base64'
      };
      assets.push(asset);
      extraByHash.set(hash, asset);
      entry.status = 'downloaded'; entry.token = asset.token; entry.publicPath = asset.publicPath;
    }

    const references = entries.map((entry) => ({
      url: entry.url,
      kinds: [...entry.kinds].sort(),
      pages: [...entry.pages].sort(),
      ...(entry.fragments.size ? { fragments: [...entry.fragments].sort() } : {}),
      hidden: entry.hidden,
      visible: entry.visible,
      status: entry.status,
      ...(entry.token ? { token: entry.token, publicPath: entry.publicPath } : {}),
      ...(entry.reason ? { reason: entry.reason } : {}),
      ...(entry.bytes ? { bytes: entry.bytes } : {}),
      ...(entry.contentType ? { contentType: entry.contentType } : {})
    }));
    const count = (status) => references.filter((item) => item.status === status).length;
    capture.deterministic = {
      ...(capture.deterministic || {}),
      extraAssets: {
        version: 1,
        tokenPattern: `${TOKEN_PREFIX}<n>__`,
        references,
        assets,
        legacy: {
          missingReferences: (legacy.missingReferences || []).map((image) => ({ page: image.pagePath ?? image.page ?? null, url: image.src ?? image.url ?? null, selector: image.selector ?? null, source: image.source ?? null })),
          budgetDropped: (legacy.budgetDropped || []).map(({ url, reason, bytes }) => ({ url: url == null ? null : String(url), reason: reason ?? null, bytes: bytes ?? null }))
        },
        responses: {
          entries: [...responses.values()].map((entry) => ({ url: entry.url, resourceType: entry.resourceType, status: entry.status, routes: [...entry.routes].sort() })).sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0)),
          dropped: responsesDropped
        },
        totals: {
          references: references.length,
          legacy: count('legacy'),
          legacySameBytes: count('legacy-same-bytes'),
          downloaded: count('downloaded'),
          unavailable: count('unavailable'),
          assets: assets.length,
          bytes: usedBytes,
          inlineDataUrls,
          referencesDropped
        },
        limits: { ...limits }
      }
    };
    return capture.deterministic.extraAssets;
  }

  return { observe, collectPage, finalize };
}

module.exports = { createCollector, readExtraReferencesInPage, acceptedType, fetchOne, TOKEN_PREFIX, AUDIO_TYPES };
