'use strict';

// Original HTML and page states for deterministic cloning (WP1.2). Runs ONLY when CLONE_CAPTURE_DETAIL is on; the legacy capture
// (extraction.html and every other legacy field) is not changed. Everything goes under page.deterministic.html.
//
// Per page:
//   raw              the HTML document as the server sends it, fetched again through the crawler's validated fetcher (public hosts
//                    only, every redirect checked, size-capped) from the page's final URL: source 'refetch'. (The crawler's own
//                    navigation response is not reachable at the capture point without changing the crawler's navigation code.)
//   preInteraction   the rendered DOM BEFORE the crawler scrolls, dismisses banners, opens <details>, clicks "load more", expands
//                    accordions or cycles tabs: open shadow roots included (as <template shadowrootmode="open">), <template>
//                    contents included, URLs as authored (resolve them against baseUrl). Nothing is stripped except what
//                    htmlNeutralize removes (script bodies, event handlers, script URLs, token values).
//   states           the interactive elements (toggles with aria-expanded, tabs, <details>, load-more buttons, Bootstrap-style
//                    toggles) and their state before the crawler's interactions and at the moment the page is read
//   interactions     what changed between the two: which toggles opened, tabs were selected, <details> opened, load-more buttons
//                    were used, with the controlled panel's visibility before and after
// The crawler's interaction code is not changed: states are observed before and after it runs, so nothing here clicks anything.
// Both HTML documents are neutralized before they are kept (no executable JavaScript bodies are stored). Nothing is logged.

const { createHash } = require('node:crypto');
const { neutralizeHtml } = require('./htmlNeutralize');

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const bytes = (text) => Buffer.byteLength(text, 'utf8');

/** Runs in the page: the interactive elements and their state. Read-only. */
function readStatesInPage({ maxElements }) {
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
      const tag = node.localName;
      let index = 1;
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) if (sibling.localName === tag) index += 1;
      parts.unshift(`${tag}:nth-of-type(${index})`);
      node = node.parentElement;
    }
    return parts.join(' > ');
  };
  const loadMore = /^\s*(load|show|view|see|read)\s+(more|all)\b/i;
  const label = (element) => (element.innerText || element.getAttribute('aria-label') || element.getAttribute('title') || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  const candidates = [...document.querySelectorAll('[aria-expanded],[role="tab"],details,[data-bs-toggle],[data-toggle],button,[role="button"]')];
  const elements = [];
  let dropped = 0;
  for (const element of candidates) {
    const tag = element.localName;
    const role = element.getAttribute('role');
    const toggleKind = element.getAttribute('data-bs-toggle') || element.getAttribute('data-toggle');
    const text = label(element);
    let kind = null;
    if (tag === 'details') kind = 'details';
    else if (role === 'tab' || toggleKind === 'tab' || toggleKind === 'pill') kind = 'tab';
    else if (element.hasAttribute('aria-expanded') || toggleKind === 'collapse' || toggleKind === 'dropdown') kind = 'toggle';
    else if ((tag === 'button' || role === 'button') && loadMore.test(text)) kind = 'load-more';
    if (!kind) continue;
    if (elements.length >= maxElements) { dropped += 1; continue; }
    const controls = element.getAttribute('aria-controls') || (element.getAttribute('data-bs-target') || element.getAttribute('data-target') || element.getAttribute('href') || '').replace(/^#/, '') || null;
    const panel = controls ? document.getElementById(controls.split(/\s+/)[0]) : null;
    elements.push({
      selector: cssPath(element), kind, tag, role, label: text,
      ariaExpanded: element.getAttribute('aria-expanded'), ariaSelected: element.getAttribute('aria-selected'),
      open: tag === 'details' ? element.open : null, disabled: Boolean(element.disabled), visible: visible(element),
      controls: panel ? controls : (element.getAttribute('aria-controls') || null), panelVisible: panel ? visible(panel) : null
    });
  }
  return {
    url: location.href,
    elementCount: document.getElementsByTagName('*').length,
    height: Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0),
    elements,
    dropped
  };
}

/** Runs in the page: the whole document as HTML with open shadow roots and template contents. Read-only. */
function serializeDocumentInPage() {
  const roots = [];
  const walk = (root) => {
    for (const element of root.querySelectorAll('*')) {
      if (element.shadowRoot) { roots.push(element.shadowRoot); walk(element.shadowRoot); }
    }
  };
  walk(document);
  let inner = null;
  let method = 'innerHTML';
  try {
    if (typeof document.documentElement.getHTML === 'function') {
      inner = document.documentElement.getHTML({ serializableShadowRoots: true, shadowRoots: roots });
      method = 'getHTML';
    }
  } catch { inner = null; }
  if (inner == null) inner = document.documentElement.innerHTML;
  const escapeAttribute = (value) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const attributes = [...document.documentElement.attributes].map((attribute) => ` ${attribute.name}="${escapeAttribute(attribute.value)}"`).join('');
  const doctype = document.doctype
    ? `<!DOCTYPE ${document.doctype.name}${document.doctype.publicId ? ` PUBLIC "${document.doctype.publicId}"` : ''}${document.doctype.systemId ? `${document.doctype.publicId ? '' : ' SYSTEM'} "${document.doctype.systemId}"` : ''}>`
    : '';
  return {
    html: `${doctype}<html${attributes}>${inner}</html>`,
    method,
    baseUrl: document.baseURI,
    url: location.href,
    shadowRoots: roots.length,
    shadowRootsSerialized: method === 'getHTML' ? roots.length : 0,
    templates: document.querySelectorAll('template').length
  };
}

/** The changes between two state readings. */
function diffStates(before, after) {
  const afterBySelector = new Map((after?.elements || []).map((element) => [element.selector, element]));
  const afterByLabel = new Map((after?.elements || []).map((element) => [`${element.kind}|${element.label}`, element]));
  const interactions = [];
  for (const element of before?.elements || []) {
    const later = afterBySelector.get(element.selector) || afterByLabel.get(`${element.kind}|${element.label}`) || null;
    const base = { kind: element.kind, selector: element.selector, label: element.label, role: element.role, controls: element.controls };
    if (element.kind === 'load-more') {
      if (!later || later.disabled || !later.visible || (after.elementCount > before.elementCount)) {
        interactions.push({ ...base, presentAfter: Boolean(later), disabledAfter: later ? later.disabled : null, elementCountBefore: before.elementCount, elementCountAfter: after.elementCount, heightBefore: before.height, heightAfter: after.height });
      }
      continue;
    }
    if (!later) continue;
    const changed = element.ariaExpanded !== later.ariaExpanded || element.ariaSelected !== later.ariaSelected || element.open !== later.open || element.panelVisible !== later.panelVisible;
    if (!changed) continue;
    interactions.push({
      ...base,
      ariaExpandedBefore: element.ariaExpanded, ariaExpandedAfter: later.ariaExpanded,
      ariaSelectedBefore: element.ariaSelected, ariaSelectedAfter: later.ariaSelected,
      openBefore: element.open, openAfter: later.open,
      panelVisibleBefore: element.panelVisible, panelVisibleAfter: later.panelVisible
    });
  }
  return interactions;
}

/**
 * One collector per capture; null when detail capture is off (then nothing here runs).
 * `fetchText(url)` is the crawler's validated, size-capped fetcher. `settings` defaults to aiConfig.cloneCaptureSettings().
 */
function createCollector({ fetchText, settings = require('../../../config/aiConfig').cloneCaptureSettings() } = {}) {
  if (!settings?.detail) return null;
  const { maxBytes, maxStateElements } = settings.html;

  /** A neutralized document, or a description of why it is not kept (never dropped silently). */
  const keepDocument = (text, extra = {}) => {
    const originalBytes = bytes(text);
    const originalSha256 = sha256(text);
    if (originalBytes > maxBytes) return { ...extra, dropped: 'too-large', originalBytes, originalSha256, maxBytes };
    const { html, report } = neutralizeHtml(text);
    return { ...extra, text: html, bytes: bytes(html), sha256: sha256(html), originalBytes, originalSha256, neutralized: report };
  };

  /** Before the crawler's scroll and interactions: the document and the interactive states. Read-only in the page. */
  async function beforeInteraction(page) {
    const [documentSnapshot, states] = await Promise.all([page.evaluate(serializeDocumentInPage), page.evaluate(readStatesInPage, { maxElements: maxStateElements })]);
    const { html, ...meta } = documentSnapshot;
    return { preInteraction: keepDocument(html, meta), states };
  }

  /** When the page is read: the states again, the interactions between, and the raw HTML. Returns page.deterministic.html. */
  async function afterInteraction(page, before) {
    const states = await page.evaluate(readStatesInPage, { maxElements: maxStateElements });
    const url = page.url();
    let raw;
    try {
      const text = await fetchText(url);
      raw = typeof text === 'string' ? keepDocument(text, { source: 'refetch', url }) : { source: 'refetch', url, unavailable: 'not-fetched' };
    } catch (error) {
      raw = { source: 'refetch', url, unavailable: 'fetch-failed', error: String(error?.code || error?.name || 'Error') };
    }
    return {
      version: 1,
      raw,
      preInteraction: before?.preInteraction || { unavailable: 'not-captured' },
      states: { before: before?.states || null, after: states },
      interactions: before?.states ? diffStates(before.states, states) : []
    };
  }

  return { beforeInteraction, afterInteraction };
}

module.exports = { createCollector, readStatesInPage, serializeDocumentInPage, diffStates };
