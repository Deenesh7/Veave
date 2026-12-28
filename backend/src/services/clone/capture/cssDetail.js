'use strict';

// Detailed stylesheet capture for deterministic cloning (WP1.3). Runs ONLY when CLONE_CAPTURE_DETAIL is on; the legacy capture
// (capturedCss.collectPageStylesheets, the 6 MB site budget, buildScopedCss) is not changed and its output stays byte-identical.
//
// What the legacy capture loses and this records, per page, under page.deterministic.stylesheets (never a legacy field):
//   * @import: the imported sheets themselves (legacy keeps only the "@import url(...)" line), followed recursively up to
//     CLONE_CAPTURE_CSS_IMPORT_DEPTH, each with its own base URL; imports the page cannot read (another origin) are fetched through
//     the crawler's validated fetcher and their own @imports followed from the fetched source
//   * media: every sheet's media condition (link media, sheet media, import media), including sheets the legacy capture skips
//     (print, prefers-color-scheme, ...)
//   * adopted stylesheets (document.adoptedStyleSheets), which are not in document.styleSheets at all
//   * the raw fetched source of every linked or imported sheet next to the browser's CSSOM text (the source keeps what the browser
//     drops: comments, vendor rules, unsupported properties, the @import lines' layer/supports conditions)
//   * SHA-256 keys of every text, and an explicit report of everything skipped or dropped (depth, sheet limit, site byte budget,
//     unavailable), plus, per sheet, whether the legacy capture kept it and why not
// At the end of the capture, finalize() moves the texts to capture.deterministic.stylesheets (once per distinct SHA-256) and lists
// the sheets the legacy 6 MB site budget dropped.
//
// Captured CSS is data: it is never evaluated here, only read from the CSSOM or fetched as text. Nothing is logged.

const postcss = require('postcss');
const { createHash } = require('node:crypto');

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const bytes = (text) => (text == null ? 0 : Buffer.byteLength(text, 'utf8'));

/**
 * Runs in the captured page. Every stylesheet in cascade-relevant order: document sheets in document order, each followed by the
 * sheets it imports (depth first), then adopted sheets. Returns { sheets, dropped }.
 */
function readDetailedSheetsInPage({ maxSheets, maxDepth }) {
  // The legacy capture (capturedCss.readSheetsInPage) skips a sheet with this media test; recorded here so the report can say why.
  const legacyMediaSkipped = (media) => Boolean(media) && !/^(?:all|screen|)$/i.test(media.trim()) && !/min-width|max-width|screen/i.test(media);
  const sheets = [];
  const dropped = [];
  const resolve = (href, base) => { try { return new URL(href, base).href; } catch { return href || null; } };
  const visit = (sheet, { origin, parent, depth, importRule = null, position = null, documentIndex = null }) => {
    const href = sheet?.href || (importRule ? resolve(importRule.href, sheets[parent]?.base || document.baseURI) : null);
    if (sheets.length >= maxSheets) { dropped.push({ href, origin, reason: 'sheet-limit' }); return; }
    const owner = sheet?.ownerNode || null;
    const record = {
      order: sheets.length,
      origin,
      parent,
      depth,
      position,
      documentIndex,
      href,
      base: href || document.baseURI,
      media: sheet?.media?.mediaText || '',
      ownerMedia: owner && owner.getAttribute ? owner.getAttribute('media') : null,
      importMedia: importRule ? importRule.media?.mediaText || '' : null,
      layer: importRule && 'layerName' in importRule ? importRule.layerName : null,
      supports: importRule && 'supportsText' in importRule ? importRule.supportsText : null,
      disabled: Boolean(sheet?.disabled),
      title: sheet?.title || null,
      readable: false,
      text: null,
      ruleCount: null,
      legacyMediaSkipped: origin === 'link' || origin === 'style' ? legacyMediaSkipped(sheet?.media?.mediaText || '') : null
    };
    sheets.push(record);
    if (!sheet) return;
    let rules = null;
    try { rules = [...sheet.cssRules]; } catch { /* another origin: the source is fetched outside the page */ }
    if (!rules) return;
    record.readable = true;
    record.ruleCount = rules.length;
    record.text = rules.map((rule) => rule.cssText).join('\n');
    rules.forEach((rule, index) => {
      if (!(typeof CSSImportRule !== 'undefined' && rule instanceof CSSImportRule)) return;
      if (depth + 1 > maxDepth) { dropped.push({ href: resolve(rule.href, record.base), origin: 'import', parent: record.order, reason: 'import-depth' }); return; }
      visit(rule.styleSheet, { origin: 'import', parent: record.order, depth: depth + 1, importRule: rule, position: index });
    });
  };
  [...document.styleSheets].forEach((sheet, index) => visit(sheet, { origin: sheet.ownerNode && sheet.ownerNode.nodeName === 'LINK' ? 'link' : 'style', parent: null, depth: 0, documentIndex: index }));
  [...(document.adoptedStyleSheets || [])].forEach((sheet, index) => visit(sheet, { origin: 'adopted', parent: null, depth: 0, documentIndex: index }));
  return { sheets, dropped };
}

/** The @import rules of a stylesheet source: [{ href (absolute), media, layer, supports, position }]. Unparseable CSS gives []. */
function importsInSource(text, base) {
  let root;
  try { root = postcss.parse(text); } catch { return []; }
  const out = [];
  let position = 0;
  root.each((node) => {
    position += 1;
    if (node.type !== 'atrule' || node.name.toLowerCase() !== 'import') return;
    const match = node.params.match(/^\s*(?:url\(\s*(["']?)([^"')]+)\1\s*\)|(["'])([^"']+)\3)\s*(.*)$/i);
    if (!match) return;
    let href;
    try { href = new URL(match[2] || match[4], base).href; } catch { return; }
    let rest = match[5] || '';
    const layer = rest.match(/^layer(?:\(([^)]*)\))?\s*/i);
    if (layer) rest = rest.slice(layer[0].length);
    const supports = rest.match(/^supports\(((?:[^()]|\([^()]*\))*)\)\s*/i);
    if (supports) rest = rest.slice(supports[0].length);
    out.push({ href, media: rest.trim(), layer: layer ? (layer[1] || '') : null, supports: supports ? supports[1] : null, position: position - 1 });
  });
  return out;
}

/**
 * One collector per capture. Returns null when detail capture is off (then nothing here runs).
 * `fetchText(href)` is the crawler's validated, size-capped fetcher. `settings` defaults to aiConfig.cloneCaptureSettings().
 */
function createCollector({ fetchText, settings = require('../../../config/aiConfig').cloneCaptureSettings() } = {}) {
  if (!settings?.detail) return null;
  const { maxBytes, maxSheets, importDepth } = settings.css;
  const fetched = new Map(); // href -> Promise<string|null>, once per site
  const kept = new Set(); // SHA-256 of every text kept (counted against the site budget once)
  let keptBytes = 0;
  const fetchOnce = (href) => {
    if (!href || !/^https?:\/\//i.test(href)) return Promise.resolve(null);
    if (!fetched.has(href)) fetched.set(href, Promise.resolve().then(() => fetchText(href)).then((text) => (typeof text === 'string' ? text : null), () => null));
    return fetched.get(href);
  };
  /** Keeps a text if the site budget allows: { sha256, bytes } or { dropped: 'site-budget' }. */
  const keep = (text) => {
    if (text == null) return null;
    const digest = sha256(text);
    if (kept.has(digest)) return { sha256: digest, bytes: bytes(text), text };
    const size = bytes(text);
    if (keptBytes + size > maxBytes) return { sha256: digest, bytes: size, dropped: 'site-budget' };
    kept.add(digest);
    keptBytes += size;
    return { sha256: digest, bytes: size, text };
  };

  /**
   * Records every stylesheet of a captured page. `legacySheets` is what collectPageStylesheets returned for the same page (to report
   * which sheets the legacy capture kept). Returns the value for page.deterministic.stylesheets.
   */
  async function collectPage(page, legacySheets = []) {
    const { sheets, dropped } = await page.evaluate(readDetailedSheetsInPage, { maxSheets, maxDepth: importDepth });
    const legacyHrefs = new Set((legacySheets || []).map((sheet) => sheet.href).filter(Boolean));
    const records = [];
    const add = (record) => { if (records.length >= maxSheets) { dropped.push({ href: record.href, origin: record.origin, reason: 'sheet-limit' }); return null; } records.push(record); return record; };

    for (const sheet of sheets) {
      const raw = sheet.href && sheet.origin !== 'adopted' ? await fetchOnce(sheet.href) : null;
      add({ ...sheet, rawText: raw });
    }
    // Sheets the page could not read (another origin): their @imports are invisible in the CSSOM, so they are followed from the source.
    const queue = records.filter((record) => !record.readable && record.rawText);
    while (queue.length) {
      const parent = queue.shift();
      for (const item of importsInSource(parent.rawText, parent.href || parent.base)) {
        if (parent.depth + 1 > importDepth) { dropped.push({ href: item.href, origin: 'import', parent: parent.order, reason: 'import-depth' }); continue; }
        const raw = await fetchOnce(item.href);
        const record = add({
          order: records.length, origin: 'import', parent: parent.order, depth: parent.depth + 1, position: item.position, documentIndex: null,
          href: item.href, base: item.href, media: item.media, ownerMedia: null, importMedia: item.media, layer: item.layer, supports: item.supports,
          disabled: false, title: null, readable: false, text: null, ruleCount: null, legacyMediaSkipped: null, rawText: raw, fromSource: true
        });
        if (record && raw) queue.push(record);
      }
    }

    const out = records.map((record) => {
      const cssom = keep(record.text);
      const source = keep(record.rawText);
      const legacy = record.origin === 'link' || record.origin === 'style'
        ? legacyStatus(record, legacyHrefs)
        : { kept: false, reason: record.origin === 'adopted' ? 'adopted-sheets-not-read' : 'imports-not-followed' };
      const unavailable = !record.readable && record.rawText == null ? (record.href ? 'not-fetched' : 'not-readable') : null;
      return {
        key: (cssom || source)?.sha256 || null,
        order: record.order, origin: record.origin, parent: record.parent, depth: record.depth, position: record.position, documentIndex: record.documentIndex,
        href: record.href, base: record.base, media: record.media, ownerMedia: record.ownerMedia, importMedia: record.importMedia, layer: record.layer,
        supports: record.supports, disabled: record.disabled, title: record.title, readable: record.readable, ruleCount: record.ruleCount,
        fromSource: Boolean(record.fromSource),
        cssom: cssom ? { sha256: cssom.sha256, bytes: cssom.bytes, ...(cssom.dropped ? { dropped: cssom.dropped } : { text: cssom.text }) } : null,
        source: source ? { sha256: source.sha256, bytes: source.bytes, ...(source.dropped ? { dropped: source.dropped } : { text: source.text }) } : null,
        unavailable,
        legacy
      };
    });
    return { version: 1, sheets: out, dropped };
  }

  function legacyStatus(record, legacyHrefs) {
    if (record.href) return legacyHrefs.has(record.href) ? { kept: true, reason: null } : { kept: false, reason: record.legacyMediaSkipped ? 'media' : 'not-collected' };
    if (record.legacyMediaSkipped) return { kept: false, reason: 'media' };
    return { kept: null, reason: 'inline sheets are matched by content in the legacy capture, not by URL' };
  }

  /** Snapshot of the legacy per-page sheets, taken just before the legacy 6 MB site budget runs (see finalize). */
  function noteLegacySheets(pages) {
    return (pages || []).map((page) => ({ path: page.path, sheets: (page.stylesheets || []).map((sheet) => ({ key: sheet.key, href: sheet.href || null, bytes: String(sheet.text || '').length })) }));
  }

  /**
   * After the legacy budget ran: moves every kept text to capture.deterministic.stylesheets.texts (once per SHA-256; pages keep the
   * SHA-256 references) and lists the legacy sheets the 6 MB site budget dropped. Changes no legacy field.
   */
  function finalize(capture, legacySnapshot = []) {
    const texts = {};
    for (const page of capture.pages || []) {
      for (const sheet of page.deterministic?.stylesheets?.sheets || []) {
        for (const part of [sheet.cssom, sheet.source]) {
          if (part?.text == null) continue;
          texts[part.sha256] = part.text;
          delete part.text;
        }
      }
    }
    const byPath = new Map((capture.pages || []).map((page) => [page.path, new Set(page.stylesheetKeys || [])]));
    const legacyBudgetDropped = [];
    for (const { path, sheets } of legacySnapshot) {
      for (const sheet of sheets) if (!byPath.get(path)?.has(sheet.key)) legacyBudgetDropped.push({ page: path, key: sheet.key, href: sheet.href, bytes: sheet.bytes, reason: 'legacy-site-budget' });
    }
    capture.deterministic = {
      ...(capture.deterministic || {}),
      stylesheets: { version: 1, texts, keptBytes, maxBytes, legacyBudgetDropped }
    };
    return capture;
  }

  return { collectPage, noteLegacySheets, finalize };
}

module.exports = { createCollector, readDetailedSheetsInPage, importsInSource };
