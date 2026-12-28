const { untrustedFetch } = require('../security/networkPolicy'); // every download of an untrusted URL: DNS-pinned, redirects re-validated (WP2 / F-SEC5)
const { ValidationError } = require('../../utils/errors');
const { sniffImage } = require('../ai/remoteImageLocalizer');
const urlGuard = require('../ai/research/browser/safety').createHostGuard();

const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const PICTURE_MAX = 8 * 1024 * 1024;
const PAGE_MAX = 1024 * 1024;
const MAX_HOPS = 5;
const ALLOWED = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);

function problem(message, code, details) {
  return Object.assign(new ValidationError(message), { code, ...(details ? { details } : {}) });
}

/** What was pasted -> the address to fetch. Query strings and signatures are never touched. */
function pictureAddress(value) {
  let text = String(value || '').trim().replace(/^<(.*)>$/, '$1').replace(/^["'](.*)["']$/, '$1').trim();
  if (/^\/\/[^/]/.test(text)) text = `https:${text}`;
  if (/^data:image\//i.test(text)) return text;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(text)) text = `https://${text}`;
  try {
    const parsed = new URL(text);
    if (/(^|\.)google\.[a-z.]+$/i.test(parsed.hostname)) {
      // A Google Images result link carries the real picture; a redirect link carries the page it goes to.
      const wrapped = parsed.searchParams.get('imgurl') || (/^\/url$/.test(parsed.pathname) ? (parsed.searchParams.get('url') || parsed.searchParams.get('q')) : '');
      if (wrapped && /^https?:\/\//i.test(wrapped)) return wrapped;
    }
  } catch { /* validated by the caller */ }
  return text;
}

async function readBody(response, limit, tooBig) {
  const chunks = [];
  let total = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) throw tooBig();
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}

async function download(address, accept = 'image/avif,image/webp,image/png,image/jpeg,image/*,*/*;q=0.5') {
  let current = address;
  for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
    try { await urlGuard(current); } catch (error) { throw problem(`That address cannot be used: ${error.message}`, 'UNSAFE_ADDRESS'); }
    let response;
    try {
      response = await untrustedFetch(current, { redirect: 'manual', headers: { 'user-agent': BROWSER_UA, accept, referer: `${new URL(current).origin}/` }, signal: AbortSignal.timeout(20000) });
    } catch (error) {
      throw problem(`That address could not be reached (${error.cause?.code || error.message}).`, 'UNREACHABLE');
    }
    if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
      response.body?.cancel().catch(() => {});
      current = new URL(response.headers.get('location'), current).href;
      continue;
    }
    if (response.status !== 200) {
      response.body?.cancel().catch(() => {});
      throw problem(`The website refused the download (HTTP ${response.status}). Save the picture to your computer and upload it instead.`, 'REFUSED');
    }
    const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const declared = Number.parseInt(response.headers.get('content-length') || '0', 10);
    const isPage = /^(text\/html|application\/xhtml\+xml)$/.test(contentType);
    const limit = isPage ? PAGE_MAX : PICTURE_MAX;
    if (declared > limit && !isPage) { response.body?.cancel().catch(() => {}); throw problem('The picture is larger than 8 MB.', 'TOO_LARGE'); }
    const buffer = await readBody(response, limit, () => (isPage ? problem('That address is a web page, not a picture.', 'NOT_A_PICTURE') : problem('The picture is larger than 8 MB.', 'TOO_LARGE')));
    return { buffer, contentType, finalUrl: current };
  }
  throw problem('That address redirects too many times.', 'TOO_MANY_REDIRECTS');
}

/** Pictures a web page names for itself (social preview, image link, large pictures in the page), as absolute addresses. */
function pageCandidates(html, base) {
  const found = [];
  const add = (value) => {
    try {
      const url = new URL(String(value || '').replace(/&amp;/g, '&').trim(), base);
      if (['http:', 'https:'].includes(url.protocol) && !found.includes(url.href)) found.push(url.href);
    } catch { /* not an address */ }
  };
  const text = html.toString('utf8');
  for (const tag of text.match(/<meta\b[^>]*>/gi) || []) {
    if (/(?:property|name)=["'](?:og:image(?::secure_url|:url)?|twitter:image(?::src)?)["']/i.test(tag)) add(/content=["']([^"']+)["']/i.exec(tag)?.[1]);
  }
  for (const tag of text.match(/<link\b[^>]*>/gi) || []) {
    if (/rel=["']image_src["']/i.test(tag)) add(/href=["']([^"']+)["']/i.exec(tag)?.[1]);
  }
  for (const tag of (text.match(/<img\b[^>]*>/gi) || []).slice(0, 60)) {
    const src = /\bsrc=["']([^"']+)["']/i.exec(tag)?.[1];
    if (src && !/^data:/i.test(src) && !/(sprite|logo|icon|pixel|tracking|1x1)/i.test(src)) add(src);
  }
  return found.slice(0, 8);
}

function pageProblem(original, page) {
  const host = (() => { try { return new URL(original).hostname; } catch { return ''; } })();
  const candidates = pageCandidates(page.buffer, page.finalUrl);
  const google = /(^|\.)google\.[a-z.]+$/i.test(host);
  const message = google
    ? 'That is a Google search page, not a picture. In Google Images click the picture, then right-click the large preview and choose “Copy image address” (or “Copy image”, then press Ctrl/Cmd + V here).'
    : candidates.length
      ? 'That address is a web page, not a picture. Pick one of the pictures found on it below, or open the picture on its own and copy its image address.'
      : 'That address is a web page, not a picture. Open the picture on its own, then copy its image address.';
  return problem(message, 'NOT_A_PICTURE', { candidates: google ? [] : candidates });
}

/** Fetches a picture from a public address. The bytes decide what it is, never the file name or the Content-Type header. */
async function fetchPicture(value) {
  const address = pictureAddress(value);
  const data = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(address);
  if (data) {
    const buffer = Buffer.from(data[1].replace(/\s+/g, ''), 'base64');
    if (buffer.length > PICTURE_MAX) throw problem('The picture is larger than 8 MB.', 'TOO_LARGE');
    return { buffer, name: 'web-picture' };
  }
  let parsed;
  try { parsed = new URL(address); } catch { throw problem('That is not a web address. Paste a link that starts with http:// or https://.', 'INVALID_URL'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw problem('Only http and https addresses can be used.', 'INVALID_URL');

  const page = await download(address);
  const sniffed = sniffImage(page.buffer);
  if (!sniffed) {
    const head = page.buffer.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
    if (/^(text\/html|application\/xhtml\+xml)$/.test(page.contentType) || /^(<!doctype html|<html|<head|<body|<\?xml)/.test(head)) throw pageProblem(address, page);
    throw problem('That address is not a picture this site can use. Use a PNG, JPEG, WebP, GIF or AVIF picture.', 'UNSUPPORTED');
  }
  if (!ALLOWED.has(sniffed.mime)) throw problem('That picture type is not supported. Use a PNG, JPEG, WebP, GIF or AVIF picture.', 'UNSUPPORTED');
  let name = 'web-picture';
  try { name = decodeURIComponent(new URL(page.finalUrl).pathname.split('/').pop() || '').replace(/\.[a-z0-9]+$/i, '').replace(/[^\w.-]+/g, '-').slice(0, 60) || name; } catch { /* keep the default */ }
  return { buffer: page.buffer, name };
}

/**
 * The markup of a public web page, read the same safe way pictures are (public addresses only, limited size, limited redirects).
 * Returns { html, finalUrl }. Used to tie the people on a page to their pictures from the page's own structure.
 */
async function fetchPage(value) {
  let parsed;
  try { parsed = new URL(String(value || '').trim()); } catch { throw problem('That is not a web address.', 'INVALID_URL'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw problem('Only http and https addresses can be used.', 'INVALID_URL');
  const page = await download(parsed.href, 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5');
  if (!/^(text\/html|application\/xhtml\+xml)$/.test(page.contentType)) throw problem('That address is not a web page.', 'NOT_A_PAGE');
  return { html: page.buffer.toString('utf8'), finalUrl: page.finalUrl };
}

module.exports = { fetchPicture, fetchPage, pictureAddress, pageCandidates };
