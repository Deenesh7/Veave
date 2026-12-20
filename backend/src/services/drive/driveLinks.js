/**
 * Google Drive links written in an owner's instruction ("make the website from the photos in this folder: https://drive.google.com/...").
 * Only the id (and the resource key some link-shared files carry) is kept; the link itself is never stored or sent anywhere else.
 */
const ID = /^[A-Za-z0-9_-]{10,128}$/;
const MAX_LINKS = 8;
const URL_PATTERN = /https?:\/\/(?:drive|docs)\.google\.com\/[^\s<>"')\]]+/gi;

function parse(raw) {
  let url;
  try { url = new URL(raw.replace(/[.,;:!?]+$/, '')); } catch { return { invalid: raw }; }
  const path = url.pathname;
  let kind = null; let id = null; let doc = '';
  let match = /\/folders\/([A-Za-z0-9_-]+)/.exec(path);
  if (match) { kind = 'folder'; id = match[1]; }
  else if ((match = /\/file\/d\/([A-Za-z0-9_-]+)/.exec(path))) { kind = 'file'; id = match[1]; }
  else if ((match = /^\/(document|spreadsheets|presentation)\/d\/([A-Za-z0-9_-]+)/.exec(path))) { kind = 'file'; id = match[2]; doc = match[1]; }
  else if (/\/(open|uc|thumbnail|folderview|embeddedfolderview)$/.test(path) && url.searchParams.get('id')) {
    id = url.searchParams.get('id'); kind = /folderview/.test(path) ? 'folder' : 'unknown';
  }
  if (!id || !ID.test(id)) return { invalid: raw };
  // "#only=id1,id2": the owner ticked these files in the Drive window, so only they are used.
  const only = (/(?:^|[#&])only=([A-Za-z0-9_,-]+)/.exec(url.hash) || [])[1];
  const picked = only ? [...new Set(only.split(',').filter((item) => ID.test(item)))].slice(0, 60) : [];
  return { link: { kind, id, resourceKey: url.searchParams.get('resourcekey') || '', ...(doc ? { doc } : {}), ...(picked.length ? { only: picked } : {}) } };
}

/** The links of a text, in order and without repeats: [{ kind: 'folder' | 'file' | 'unknown', id, resourceKey }]. */
function extractDriveLinks(text) {
  const out = []; const seen = new Set();
  for (const raw of String(text || '').match(URL_PATTERN) || []) {
    const { link } = parse(raw);
    if (!link || seen.has(link.id)) continue;
    seen.add(link.id); out.push(link);
    if (out.length >= MAX_LINKS) break;
  }
  return out;
}

/** Links that point at Google Drive or Docs but carry no usable file or folder id (cut off, mistyped, or a page of Drive itself). */
function invalidDriveLinks(text) {
  return (String(text || '').match(URL_PATTERN) || []).map((raw) => ({ raw, ...parse(raw) })).filter((item) => item.invalid).map((item) => item.raw.replace(/[.,;:!?]+$/, '').slice(0, 200));
}

module.exports = { extractDriveLinks, invalidDriveLinks, MAX_LINKS };
