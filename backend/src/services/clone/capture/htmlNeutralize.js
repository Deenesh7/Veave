'use strict';

// Makes captured HTML safe to KEEP (deterministic cloning, WP1.2; approved rule: no executable JavaScript bodies are stored), while
// keeping every other byte exactly as it was. It is not a sanitizer for rendering: anything rendered from a capture is still
// sanitized at render time. It only removes what would run, and secrets that a page puts in its markup:
//   * the body of every inline <script> that is not a JSON data block (application/ld+json, application/json); the empty element
//     and its attributes stay, so the document structure is unchanged, and each removed body is described (type, src, bytes, hash)
//   * every on* event-handler attribute (names are counted)
//   * javascript: / vbscript: URLs in URL attributes (also when written with entities, tabs or newlines)
//   * values of hidden form fields and meta tags whose names look like tokens (csrf, xsrf, nonce, token, session ...), and values of
//     token-like query parameters in URL attributes (token, access_token, signature, sig, session, sid, auth, key, apikey, code ...)
// Everything else (text, comments, styles, other attributes, whitespace, attribute quoting) is copied unchanged.
//
// A byte-preserving scanner (not a DOM round trip, which would re-serialize the whole document). It follows the HTML tokenizer where
// it matters here: comments, doctype/processing instructions, end tags, start tags with quoted and unquoted attributes, and raw-text
// elements (script, style, textarea, title, xmp, iframe, noembed, noframes, noscript, plaintext) whose content is not markup.

const { createHash } = require('node:crypto');

const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']);
const JSON_SCRIPT_TYPES = new Set(['application/ld+json', 'application/json']);
const URL_ATTRIBUTES = new Set(['href', 'src', 'action', 'formaction', 'xlink:href', 'poster', 'background', 'cite', 'data', 'ping', 'manifest', 'codebase', 'longdesc', 'usemap', 'dynsrc', 'lowsrc']);
const TOKEN_NAME = /(?:csrf|xsrf|nonce|token|authenticity|session|requestverification|captcha|secret|password|passwd)/i;
const SECRET_PARAM = /^(?:token|access_token|id_token|refresh_token|auth|authorization|auth_token|session|sessionid|session_id|sid|signature|sig|key|apikey|api_key|code|password|passwd|secret|client_secret|x-amz-signature|x-amz-credential|x-amz-security-token)$/i;
const REDACTED = 'REDACTED';

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** Decodes the entities that can hide a scheme (numeric, and the few named ones that matter) and drops ignorable characters. */
function schemeOf(value) {
  const decoded = String(value)
    .replace(/&#x([0-9a-f]+);?/gi, (m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&colon;/gi, ':').replace(/&tab;/gi, '\t').replace(/&newline;/gi, '\n');
  // URL parsing strips leading C0 controls and spaces, and removes tabs and newlines anywhere.
  const compact = decoded.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+/, '').toLowerCase();
  const match = compact.match(/^([a-z][a-z0-9+.-]*):/);
  return match ? match[1] : null;
}

/** The text of an attribute value as the browser reads it (character references decoded). */
function decodeAttribute(value) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', colon: ':', tab: '\t', newline: '\n' };
  return String(value)
    .replace(/&#x([0-9a-f]+);?/gi, (m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (m, name) => named[name.toLowerCase()] ?? m);
}

/** Replaces the values of token-like query parameters in a URL attribute value (raw, possibly with &amp;). Returns [value, count]. */
function redactQuery(value) {
  let count = 0;
  // "&amp;" must be tried before a bare "&", or the parameter name would be read as "amp;name".
  const out = String(value).replace(/(&amp;|[?&])([^=&#\s"';]+)=([^&#\s"']*)/g, (match, sep, name, paramValue) => {
    let decodedName = name;
    try { decodedName = decodeURIComponent(name); } catch { /* keep raw */ }
    if (!SECRET_PARAM.test(decodedName) || paramValue === '' || paramValue === REDACTED) return match;
    count += 1;
    return `${sep}${name}=${REDACTED}`;
  });
  return [out, count];
}

/** Parses the attributes of a start tag from `from` (just after the tag name). Returns { attributes, end, selfClosing }. */
function readAttributes(html, from) {
  const attributes = [];
  let j = from;
  const n = html.length;
  while (j < n) {
    while (j < n && /[\s/]/.test(html[j])) j += 1;
    if (j >= n) break;
    if (html[j] === '>') return { attributes, end: j + 1 };
    const nameStart = j;
    while (j < n && !/[\s"'>/=]/.test(html[j])) j += 1;
    if (j === nameStart) { j += 1; continue; } // a stray quote: skip it, as the tokenizer does
    const name = html.slice(nameStart, j);
    let k = j;
    while (k < n && /\s/.test(html[k])) k += 1;
    if (html[k] !== '=') { attributes.push({ name, start: nameStart, end: j, value: null }); continue; }
    k += 1;
    while (k < n && /\s/.test(html[k])) k += 1;
    let value;
    let valueStart;
    let valueEnd;
    let quote = null;
    if (html[k] === '"' || html[k] === "'") {
      quote = html[k];
      valueStart = k + 1;
      const close = html.indexOf(quote, valueStart);
      valueEnd = close < 0 ? n : close;
      value = html.slice(valueStart, valueEnd);
      j = close < 0 ? n : close + 1;
    } else {
      valueStart = k;
      while (k < n && !/[\s>]/.test(html[k])) k += 1;
      valueEnd = k;
      value = html.slice(valueStart, valueEnd);
      j = k;
    }
    attributes.push({ name, start: nameStart, end: j, value, valueStart, valueEnd, quote });
  }
  return { attributes, end: n };
}

/**
 * @returns { html, report: { scriptsRemoved: [{ type, src, bytes, sha256 }], handlersRemoved: { count, names }, javascriptUrls,
 *            redactions: { hiddenFields, metaTags, queryParameters } } }
 */
function neutralizeHtml(input) {
  const html = String(input ?? '');
  const n = html.length;
  const out = [];
  const report = { scriptsRemoved: [], handlersRemoved: { count: 0, names: [] }, javascriptUrls: 0, redactions: { hiddenFields: 0, metaTags: 0, queryParameters: 0 } };
  const handlerNames = new Set();
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) { out.push(html.slice(i)); break; }
    out.push(html.slice(i, lt));
    i = lt;
    if (html.startsWith('<!--', i)) {
      const close = html.indexOf('-->', i + 4);
      const end = close < 0 ? n : close + 3;
      out.push(html.slice(i, end));
      i = end;
      continue;
    }
    if (html.startsWith('<!', i) || html.startsWith('<?', i) || html.startsWith('</', i)) {
      const close = html.indexOf('>', i + 2);
      const end = close < 0 ? n : close + 1;
      out.push(html.slice(i, end));
      i = end;
      continue;
    }
    const nameMatch = /^<([A-Za-z][^\s/>]*)/.exec(html.slice(i, i + 256));
    if (!nameMatch) { out.push('<'); i += 1; continue; }
    const tagName = nameMatch[1].toLowerCase();
    const { attributes, end } = readAttributes(html, i + nameMatch[0].length);
    const get = (name) => attributes.find((attribute) => attribute.name.toLowerCase() === name)?.value ?? null;
    // Attribute edits: [start, end, replacement]
    const edits = [];
    const isHiddenTokenField = tagName === 'input' && String(get('type') || '').toLowerCase() === 'hidden' && TOKEN_NAME.test(String(get('name') || get('id') || ''));
    const isTokenMeta = tagName === 'meta' && TOKEN_NAME.test(String(get('name') || get('property') || get('http-equiv') || ''));
    for (const attribute of attributes) {
      const lower = attribute.name.toLowerCase();
      if (/^on/.test(lower)) {
        edits.push([attribute.start, attribute.end, '']);
        report.handlersRemoved.count += 1;
        handlerNames.add(lower);
        continue;
      }
      if (attribute.value == null) continue;
      const replaceValue = (value) => {
        const quote = attribute.quote || '"';
        const escaped = value.replace(quote === '"' ? /"/g : /'/g, quote === '"' ? '&quot;' : '&#39;');
        edits.push([attribute.start, attribute.end, `${attribute.name}=${quote}${escaped}${quote}`]);
      };
      if ((isHiddenTokenField && lower === 'value') || (isTokenMeta && lower === 'content')) {
        if (attribute.value !== '' && attribute.value !== REDACTED) {
          replaceValue(REDACTED);
          if (isHiddenTokenField) report.redactions.hiddenFields += 1; else report.redactions.metaTags += 1;
        }
        continue;
      }
      if (lower === 'srcdoc') {
        // An HTML document in an attribute: neutralized like the page itself, then written back encoded.
        const inner = neutralizeHtml(decodeAttribute(attribute.value));
        if (inner.html !== decodeAttribute(attribute.value)) {
          const quote = attribute.quote || '"';
          const encoded = inner.html.replace(/&/g, '&amp;').replace(quote === '"' ? /"/g : /'/g, quote === '"' ? '&quot;' : '&#39;');
          edits.push([attribute.start, attribute.end, `${attribute.name}=${quote}${encoded}${quote}`]);
          report.scriptsRemoved.push(...inner.report.scriptsRemoved.map((item) => ({ ...item, in: 'srcdoc' })));
          report.handlersRemoved.count += inner.report.handlersRemoved.count;
          inner.report.handlersRemoved.names.forEach((name) => handlerNames.add(name));
          report.javascriptUrls += inner.report.javascriptUrls;
          for (const key of Object.keys(report.redactions)) report.redactions[key] += inner.report.redactions[key];
        }
        continue;
      }
      if (URL_ATTRIBUTES.has(lower) || lower === 'srcset') {
        const scheme = lower === 'srcset' ? null : schemeOf(attribute.value);
        if (scheme === 'javascript' || scheme === 'vbscript') {
          replaceValue('about:blank#veave-removed-script-url');
          report.javascriptUrls += 1;
          continue;
        }
        const [redacted, count] = redactQuery(attribute.value);
        if (count) { replaceValue(redacted); report.redactions.queryParameters += count; }
      }
    }
    let tag = html.slice(i, end);
    if (edits.length) {
      let rebuilt = '';
      let cursor = i;
      for (const [start, stop, replacement] of edits.sort((a, b) => a[0] - b[0])) {
        rebuilt += html.slice(cursor, start) + replacement;
        cursor = stop;
      }
      tag = rebuilt + html.slice(cursor, end);
    }
    out.push(tag);
    i = end;
    // HTML ignores a self-closing slash on these elements: <script/> still starts raw text.
    if (!RAW_TEXT.has(tagName)) continue;
    // Raw text: everything up to the matching end tag is content, not markup.
    let close = n;
    if (tagName !== 'plaintext') {
      const pattern = new RegExp(`</${tagName}(?=[\\s/>])`, 'ig');
      pattern.lastIndex = i;
      const found = pattern.exec(html);
      close = found ? found.index : n;
    }
    const content = html.slice(i, close);
    if (tagName === 'script') {
      const type = String(get('type') || '').trim().toLowerCase();
      if (content && !JSON_SCRIPT_TYPES.has(type)) {
        report.scriptsRemoved.push({ type: type || null, src: get('src'), bytes: Buffer.byteLength(content, 'utf8'), sha256: sha256(content) });
      } else out.push(content);
    } else out.push(content);
    i = close;
  }
  report.handlersRemoved.names = [...handlerNames].sort();
  return { html: out.join(''), report };
}

module.exports = { neutralizeHtml, schemeOf, redactQuery, REDACTED };
