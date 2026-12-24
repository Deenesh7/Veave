// Pure helpers behind the Content panel (no React, no store), so they can be tested on their own.

export const PHOTO_EXTENSIONS = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' };
export const PHOTO_MIME_TYPES = Object.values(PHOTO_EXTENSIONS).filter((value, index, all) => all.indexOf(value) === index);
export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
// A video (MP4 or WebM) plays behind a section. It is bigger than a picture, so it has its own limit (the server checks the real bytes).
// QuickTime (.mov, the usual recording of a Mac or iPhone) and .m4v are accepted too: the server stores them as MP4, which every browser plays.
export const VIDEO_EXTENSIONS = { mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/x-m4v' };
export const VIDEO_MIME_TYPES = Object.values(VIDEO_EXTENSIONS);
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
const extensionOf = (file) => String(file?.name || '').split('.').pop().toLowerCase();
/** A chosen file that is meant to be a video, by type or (when the browser gives none) by extension. */
export const isVideoFile = (file) => Boolean(file) && (String(file.type || '').startsWith('video/') || (!file.type && Boolean(VIDEO_EXTENSIONS[extensionOf(file)])));
/** "0:12", "1:05" for the length of a video in seconds ('' when unknown). */
export const formatDuration = (seconds) => {
  const total = Math.round(Number(seconds) || 0);
  return total > 0 ? `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}` : '';
};

/**
 * Checks one chosen file before it is sent. The browser's MIME type is only a hint (some report nothing for AVIF), so the file
 * extension is the fallback. The server always re-checks the real bytes. Returns an error a person can act on, or null.
 */
export function validatePhotoFile(file, { maxBytes = MAX_PHOTO_BYTES, allowVideo = false, maxVideoBytes = MAX_VIDEO_BYTES } = {}) {
  if (!file) return allowVideo ? 'Choose a picture or a video to upload.' : 'Choose a picture to upload.';
  const extension = extensionOf(file);
  if (allowVideo && isVideoFile(file)) {
    if (!VIDEO_MIME_TYPES.includes(file.type) && file.type) return 'Use an MP4 or WebM video. Other video formats (such as AVI or MKV) do not play in every browser.';
    if (file.size === 0) return 'The file is empty.';
    if (file.size > maxVideoBytes) return `The video is larger than ${Math.round(maxVideoBytes / 1048576)} MB. Shorten it or compress it, then upload it again.`;
    return null;
  }
  const typeOk = PHOTO_MIME_TYPES.includes(file.type) || (!file.type && Boolean(PHOTO_EXTENSIONS[extension]));
  if (!typeOk) return allowVideo ? 'Use a PNG, JPEG, WebP, GIF or AVIF picture, or an MP4 or WebM video.' : 'Use a PNG, JPEG, WebP, GIF or AVIF picture.';
  if (file.size === 0) return 'The file is empty.';
  if (file.size > maxBytes) return `The picture is larger than ${Math.round(maxBytes / 1048576)} MB.`;
  return null;
}

/** The first picture of a piece of page markup, as the path the site's code uses: { path, alt } (null when there is none). */
export function firstPictureOf(html) {
  try {
    const img = new DOMParser().parseFromString(String(html || ''), 'text/html').querySelector('img');
    if (!img) return null;
    const src = img.getAttribute('src') || '';
    const match = /\/api\/preview-assets\/[a-f0-9]+(\/[^?#]*)/i.exec(src);
    return { path: match ? match[1] : src.split(/[?#]/)[0], alt: img.getAttribute('alt') || '' };
  } catch { return null; }
}

/** What a background video must cover: the WHOLE section, not the heading or the list the AI happens to find first. */
export function wholeSectionNote(picture, { listed = true } = {}) {
  return `The section is EVERYTHING ${listed ? 'listed under SECTION CONTENT' : 'in the block that holds the picture (its text, headings, lists and figures)'}, from its first item to its last${picture ? ` (it begins with the picture "${picture.alt || picture.path}", src ${picture.path})` : ''}. Put ONE wrapper around all of those elements (give it relative, isolate and overflow-hidden, with the video absolutely positioned behind them), so the video sits behind the whole section and not behind only a heading or a list. Do not put the video in any other part of the page.`;
}

const YOUTUBE_HOSTS = /^(?:www\.|m\.|music\.)?youtube(?:-nocookie)?\.com$/i;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * Reads a YouTube address (watch?v=, youtu.be/, /shorts/, /embed/, /live/) and returns { ok: true, id } or { ok: false, error }.
 * A link without "https://" is accepted; anything that is not one video (a channel, a playlist, another site) is refused with a reason.
 */
export function parseYouTubeUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return { ok: false, error: 'Paste a YouTube link, for example https://www.youtube.com/watch?v=…', empty: true };
  if (/\s/.test(raw)) return { ok: false, error: 'A link cannot contain spaces. Paste just the YouTube address.' };
  let url;
  try { url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { return { ok: false, error: 'This does not look like a web address. Paste a link such as https://www.youtube.com/watch?v=…' }; }
  if (!/^https?:$/.test(url.protocol)) return { ok: false, error: 'Only http and https links can be used.' };
  const host = url.hostname.toLowerCase();
  let id = '';
  if (host === 'youtu.be' || host === 'www.youtu.be') id = url.pathname.split('/')[1] || '';
  else if (YOUTUBE_HOSTS.test(host)) {
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] === 'watch') id = url.searchParams.get('v') || '';
    else if (['shorts', 'embed', 'live', 'v'].includes(parts[0])) id = parts[1] || '';
    else return { ok: false, error: 'This YouTube link is not a single video. Use a link like youtube.com/watch?v=…, youtu.be/… or youtube.com/shorts/….' };
  } else return { ok: false, error: 'This is not a YouTube link. Use a link from youtube.com or youtu.be.' };
  if (!YOUTUBE_ID.test(id)) return { ok: false, error: 'The video ID in this link is not valid. Copy the link again from YouTube.' };
  return { ok: true, id };
}

/** The darkening (or lightening) layer put over a YouTube background so the text stays readable. */
export const YOUTUBE_OVERLAYS = [
  { value: 'none', label: 'None', color: null, hint: 'The video as it is' },
  { value: 'dark', label: 'Dark', color: 'rgba(0,0,0,0.45)', hint: 'Best for white text' },
  { value: 'darker', label: 'Darker', color: 'rgba(0,0,0,0.65)', hint: 'For bright videos or small text' },
  { value: 'light', label: 'Light', color: 'rgba(255,255,255,0.55)', hint: 'Best for dark text' }
];

/** The exact build the AI is asked for: the video is the section's own background layer, not a player placed in its content. */
export function youtubeBackgroundNote(id, overlay = 'dark') {
  const color = YOUTUBE_OVERLAYS.find((item) => item.value === overlay)?.color || null;
  const src = `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&mute=1&enablejsapi=1&loop=1&playlist=${id}&controls=0&playsinline=1&modestbranding=1&rel=0&iv_load_policy=3&disablekb=1&fs=0`;
  return `Use the YouTube video ${id} as the BACKGROUND of this section only, exactly like a CSS background: it is NOT a visible player or an embedded video block. Remove any other background picture or video this section has. Build it like this: give the section element "relative isolate overflow-hidden". As the FIRST child of the section add <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 overflow-hidden" style={{ containerType: 'size' }}> containing ONE <iframe src="${src}" title="" tabIndex={-1} loading="lazy" allow="autoplay; encrypted-media" referrerPolicy="strict-origin-when-cross-origin" style={{ position: 'absolute', top: '50%', left: '50%', width: 'max(100cqw, 177.78cqh)', height: 'max(100cqh, 56.25cqw)', maxWidth: 'none', transform: 'translate(-50%, -50%)', border: 0, pointerEvents: 'none' }} /> (the max() sizes make the video fill the whole section without stretching, like object-fit: cover, on desktop, tablet and mobile).${color ? ` Directly after that wrapper add <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10" style={{ background: '${color}' }} /> as the overlay that keeps the text readable.` : ' Add no overlay.'} Keep every existing element, text, layout and style of the section unchanged and above the video (the video has no controls, autoplays muted, loops and plays inline). Do not change any other section.`;
}

/** Image files from a drop or paste, by type or (when the browser gives none) by extension. */
export function imageFilesOf(list, { video = false } = {}) {
  return Array.from(list || []).filter((file) => (file.type ? file.type.startsWith('image/') : Boolean(PHOTO_EXTENSIONS[extensionOf(file)])) || (video && isVideoFile(file)));
}

/** A failed upload is worth retrying only when the file itself was fine (a network or server problem, not a wrong type or size). */
export const isRetryable = (item) => Boolean(item && item.status === 'error' && item.file && !item.invalid && !item.duplicate);

/** A network failure (no response at all), which is worth one automatic retry. */
export const isNetworkFailure = (error) => Boolean(error) && !error.response && error.code !== 'ERR_CANCELED' && error.name !== 'CanceledError';

const slugOf = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section';

/**
 * The sections the server reports for a page, as [{ id, name, order }]. Accepts the structured list (with stable ids) or plain names
 * (older servers). Ids are made unique, so two sections with the same name never collide as React keys or as selections.
 */
export function normalizeSections(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Map();
  return list.map((raw, order) => {
    const name = String((raw && typeof raw === 'object' ? raw.name : raw) ?? '').replace(/\$\{[^}]*\}|\{\{[^}]*\}\}/g, '').replace(/\s+/g, ' ').trim();
    if (!name) return null;
    const wanted = raw && typeof raw === 'object' && raw.id ? String(raw.id) : slugOf(name);
    const count = (seen.get(wanted) || 0) + 1;
    seen.set(wanted, count);
    // The lines of the page file the section covers (when the server knows them): a clicked element is placed in its section by line.
    const lines = raw && Number.isInteger(raw.line) && Number.isInteger(raw.endLine) && raw.line > 0 && raw.endLine >= raw.line ? { line: raw.line, endLine: raw.endLine } : {};
    return { id: count === 1 ? wanted : `${wanted}-${count}`, name, domId: (raw && raw.domId) || null, kind: (raw && raw.kind) || null, order, ...lines };
  }).filter(Boolean).map((item, order) => ({ ...item, order }));
}

/**
 * The photos for a page: the chosen ids that still exist in the library, in the order chosen, never counting anything removed or failed.
 * `count` is what the "n/8" counter shows.
 */
export function pagePhotos(chosen, images, max = 8) {
  const byId = new Map((images || []).map((image) => [image.id, image]));
  const ids = Object.keys(chosen || {}).filter((id) => byId.has(id));
  return { ids, count: ids.length, max, full: ids.length >= max, missing: Object.keys(chosen || {}).length - ids.length };
}

/** The text put in the instruction box when a section is clicked: it names the section so the owner only has to say what to change. */
export const sectionPrefix = (name) => `In the "${String(name).replace(/"/g, "'")}" section: `;

/**
 * Puts the section prefix at the start of the instruction. A prefix added by an earlier click is replaced (not stacked), and
 * whatever the owner already typed after it is kept.
 */
export function withSectionPrefix(text, name, previousName = null) {
  let rest = String(text || '');
  for (const old of [previousName, name]) {
    if (old && rest.startsWith(sectionPrefix(old))) { rest = rest.slice(sectionPrefix(old).length); break; }
  }
  return `${sectionPrefix(name)}${rest}`;
}

const normName = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const plainOf = (html) => String(html || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ');

/**
 * Which of the page's sections (as the server lists them) the section opened in the preview is: its 0-based index, or -1 when it
 * cannot be told for sure. The preview names a section by its DOM (aria-label, first heading, id) and the server by its source
 * (aria-label, heading, or the component's name), so they do not always agree:
 *   1. the element's own id;  2. the same name (several: the one nearest to where it is on the page);
 *   3. the one server name that the section's visible text contains;  4. a slug that happens to equal the id.
 */
/**
 * Where the preview says a clicked element is written (component identity): { file, line, component, trail }. Only well-formed values
 * are kept; anything else is null.
 */
export function cleanSource(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const file = (value) => (typeof value === 'string' && value.length <= 300 && /^[\w@./ -]+$/.test(value) && !value.includes('..') ? value : null);
  const line = (value) => (Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : null);
  if (!file(raw.file) || !line(raw.line)) return null;
  const trail = Array.isArray(raw.trail) ? raw.trail.slice(-16).map((item) => ({ name: String(item?.name || '').slice(0, 80), file: file(item?.file), usageFile: file(item?.usageFile), usageLine: line(item?.usageLine) })) : [];
  const repeatIndex = Number.isInteger(Number(raw.repeatIndex)) && Number(raw.repeatIndex) >= 0 ? Number(raw.repeatIndex) : null;
  const repeatTotal = Number.isInteger(Number(raw.repeatTotal)) && Number(raw.repeatTotal) > 0 ? Number(raw.repeatTotal) : null;
  return {
    file: file(raw.file), line: line(raw.line), component: raw.component ? String(raw.component).slice(0, 80) : null, componentId: raw.componentId ? String(raw.componentId).slice(0, 80) : null, sectionId: raw.sectionId ? String(raw.sectionId).slice(0, 80) : null,
    ...(repeatIndex !== null ? { repeatIndex } : {}),
    ...(repeatTotal !== null ? { repeatTotal } : {}),
    ...(Number.isInteger(raw.srcIndex) && raw.srcIndex >= 0 && Number.isInteger(raw.srcTotal) && raw.srcTotal > 0 ? { srcIndex: raw.srcIndex, srcTotal: raw.srcTotal } : {}),
    ...(raw.identity && typeof raw.identity === 'object' ? { identity: raw.identity } : {}),
    ...(Number.isInteger(Number(raw.column)) && Number(raw.column) > 0 ? { column: Number(raw.column) } : {}),
    ...(/^[A-Za-z][\w.-]{0,40}$/.test(String(raw.tag || '')) ? { tag: String(raw.tag) } : {}),
    ...(Array.isArray(raw.at) && raw.at.length ? { at: raw.at.slice(0, 8) } : {}),
    trail
  };
}

/** The line in the page's own file that holds the element: its own line there, or the line where its component is used there. */
export function pageAnchorLine(source, componentPath) {
  const path = String(componentPath || '').replace(/^\/+/, '');
  if (!source || !path) return null;
  if (source.file === path) return source.line;
  const trail = Array.isArray(source.trail) ? source.trail : [];
  for (let i = trail.length - 1; i >= 0; i -= 1) if (trail[i].usageFile === path && trail[i].usageLine) return trail[i].usageLine;
  return null;
}

export function matchSection(sections, { domId = '', name = '', index = -1, html = '', anchorLine = null } = {}) {
  const list = Array.isArray(sections) ? sections : [];
  const nearest = (indexes) => (indexes.length === 1 || index < 0 ? indexes[0] : indexes.reduce((best, i) => (Math.abs(i - index) < Math.abs(best - index) ? i : best), indexes[0]));
  const all = (test) => list.map((item, i) => (test(item) ? i : -1)).filter((i) => i >= 0);
  // The section's place in the code decides first (the innermost section whose lines hold it); names and ids are the fallback.
  if (Number.isInteger(anchorLine) && anchorLine > 0) {
    const holding = all((item) => Number.isInteger(item.line) && Number.isInteger(item.endLine) && item.line <= anchorLine && anchorLine <= item.endLine);
    if (holding.length) return holding.reduce((best, i) => ((list[i].endLine - list[i].line) < (list[best].endLine - list[best].line) ? i : best), holding[0]);
  }
  if (domId) {
    const byId = all((item) => item.domId === domId);
    if (byId.length) return nearest(byId);
  }
  const wanted = normName(name);
  if (wanted) {
    const byName = all((item) => normName(item.name) === wanted);
    if (byName.length) return nearest(byName);
  }
  const text = ` ${normName(plainOf(html))} `;
  if (text.trim()) {
    const inText = all((item) => normName(item.name).length >= 4 && text.includes(` ${normName(item.name)} `));
    if (inText.length === 1) return inText[0];
  }
  if (domId) {
    const bySlug = all((item) => !item.domId && item.id === domId);
    if (bySlug.length === 1) return bySlug[0];
  }
  return -1;
}

/** The ticked sections are remembered by their id (a number would point at another section once one is added or removed). */
export function tickedNumbers(stored, sections) {
  const list = Array.isArray(sections) ? sections : [];
  const numbers = (Array.isArray(stored) ? stored : []).map((value) => (typeof value === 'number' ? (list[value - 1] ? value : 0) : list.findIndex((item) => item.id === value) + 1));
  return [...new Set(numbers.filter((n) => n > 0))].sort((a, b) => a - b);
}
export const tickedIds = (numbers, sections) => [...new Set((numbers || []).map((n) => sections?.[n - 1]?.id).filter(Boolean))];

/**
 * Adds reference material after what the owner wrote, within `max` characters. The owner's own words are never cut to make room for it:
 * the context is shortened or left out instead.
 */
export function withContextWithin(base, context, max) {
  const own = String(base || '');
  if (own.length >= max) return own.slice(0, max);
  const extra = String(context || '');
  return extra ? own + extra.slice(0, max - own.length) : own;
}

/* ---- Sections picked with check boxes: the prompt bar shows their numbers, the AI is sent their names ---- */

const NUMBER_PREFIX = /^Sections? ((?:\d{2,3})(?:, \d{2,3})*): /;
const pad = (n) => String(n).padStart(2, '0');

/** "Section 03: " or "Sections 02, 05: " for the 1-based numbers given (empty when none). */
export const numberPrefix = (numbers) => {
  const list = [...new Set(numbers)].sort((a, b) => a - b);
  if (!list.length) return '';
  return `${list.length === 1 ? 'Section' : 'Sections'} ${list.map(pad).join(', ')}: `;
};

/** Replaces the number prefix at the start of the instruction (never stacks); what the owner typed after it is kept. */
export function withSectionNumbers(text, numbers) {
  const rest = String(text || '').replace(NUMBER_PREFIX, '');
  return `${numberPrefix(numbers)}${rest}`;
}

/** The numbers in the prefix of an instruction, or []. */
export const sectionNumbersIn = (text) => {
  const match = NUMBER_PREFIX.exec(String(text || ''));
  return match ? match[1].split(', ').map(Number) : [];
};

/**
 * What is sent to the AI: the prefix "Sections 02, 05: ..." becomes 'In section 02 ("Name") and section 05 ("Name"): ...' so the model
 * knows exactly which parts are meant. Returns { instruction, focus } (focus = the names, for the job record).
 */
export function expandSectionNumbers(text, sections) {
  const numbers = sectionNumbersIn(text).filter((n) => sections[n - 1]);
  if (!numbers.length) return { instruction: String(text || ''), focus: '' };
  const rest = String(text).replace(NUMBER_PREFIX, '');
  const named = numbers.map((n) => `section ${pad(n)} ("${String(sections[n - 1].name).replace(/"/g, "'")}")`);
  const lead = named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`;
  const focus = numbers.map((n) => sections[n - 1].name).join(', ').slice(0, 118);
  return { instruction: `In ${lead}: ${rest}`, focus };
}

/** What the owner typed: the studio adds the page and section context after it before sending, and that part is not shown back. */
export const userPrompt = (text) => String(text || '').split(/\s*(?:PAGE CONTEXT:|This applies to the text "|SECTION \d+ CONTENT \(|PAGE CONTENT \()/)[0].trim();

/**
 * Turns a single or multi-section focus summary ("Hero, Features") or leading instruction prefix
 * ('In section 01 ("Hero") and section 02 ("Features"): ...') into individual preview section targets.
 */
export function resolveBusySections({ focusSection = '', focusSections = null, instruction = '', sections = [] } = {}) {
  const list = Array.isArray(sections) ? sections : [];
  const toTarget = (item, fallbackIndex = -1) => ({
    id: item?.id || null,
    name: String(item?.name || '').trim(),
    domId: item?.domId || null,
    index: Number.isInteger(item?.index) ? item.index : fallbackIndex,
    total: Number.isInteger(item?.total) && item.total > 0 ? item.total : list.length
  });

  if (Array.isArray(focusSections) && focusSections.length > 0) {
    return focusSections.filter((item) => item && (item.name || item.domId)).map((item) => {
      const idx = list.findIndex((sec) => (item.id && sec.id === item.id) || sec.name === item.name);
      return idx >= 0 ? toTarget({ ...list[idx], ...item, index: idx, total: list.length }, idx) : toTarget(item);
    });
  }

  const lead = /^In ((?:section \d{2,3} \("[^"]*"\)(?:(?:, | and )section \d{2,3} \("[^"]*"\))*)): /i.exec(String(instruction || ''));
  if (lead) {
    const found = [];
    for (const m of lead[1].matchAll(/section (\d{2,3}) \("([^"]*)"\)/gi)) {
      const idx = Number(m[1]) - 1;
      const matched = list[idx] || list.find((sec) => normName(sec.name) === normName(m[2]));
      if (matched) {
        const realIdx = list.indexOf(matched);
        if (!found.some((item) => item.id && item.id === matched.id)) found.push(toTarget(matched, realIdx));
      } else {
        found.push({ id: null, name: m[2], domId: null, index: idx >= 0 ? idx : -1, total: list.length });
      }
    }
    if (found.length) return found;
  }

  const raw = String(focusSection || '').trim();
  if (!raw) return [];
  const exact = list.find((sec) => sec.name === raw || normName(sec.name) === normName(raw));
  if (exact) return [toTarget(exact, list.indexOf(exact))];

  const parts = raw.split(/\s*,\s*/).filter(Boolean);
  if (!parts.length) return [];
  return parts.map((part) => {
    const clean = part.replace(/…$/, '').trim();
    const matched = list.find((sec) => sec.name === part)
      || list.find((sec) => normName(sec.name) === normName(part))
      || (clean.length >= 4 ? list.find((sec) => sec.name.startsWith(clean)) : null);
    return matched ? toTarget(matched, list.indexOf(matched)) : { id: null, name: part, domId: null, index: -1, total: list.length };
  });
}


/** The stand-in code location of a text or picture added in the Section Edit window (it is not in the page's code until Save). */
export const PENDING_FILE = '__pending__';
export const pendingIdOf = (ref) => (ref && ref.file === PENDING_FILE ? `n${ref.line}` : null);

/**
 * What a change made to a not-yet-saved text or picture does to the list of additions waiting for Save: its size, place and rounding
 * (style), a replaced picture (src) and its alt text are kept with it, so Save writes the picture the owner chose, as they left it.
 * `toCode` turns an address shown in the window into the address written in the code. Returns the same list when nothing applies.
 */
export function applyPendingOp(inserts, data, { desktop = true, toCode = (value) => value } = {}) {
  const id = pendingIdOf(data && data.ref);
  if (!id) return inserts;
  const patch = (change) => inserts.map((item) => (item.id === id ? change(item) : item));
  if (data.kind === 'style' && data.property && !data.bp && desktop) {
    return patch((item) => {
      const style = { ...(item.style || {}) };
      style[data.property] = data.next === '' || data.next === null || data.next === undefined ? '' : String(data.next);
      return { ...item, style };
    });
  }
  if (data.kind === 'attr' && (data.attr === 'src' || data.attr === 'alt')) {
    const value = data.attr === 'src' ? toCode(String(data.next ?? '')) : String(data.next ?? '');
    return patch((item) => ({ ...item, [data.attr]: value }));
  }
  return inserts;
}

/** A moved addition: it is written next to (before, after) or inside the element it was dropped on. */
export const movePending = (inserts, pendId, ref, placement) => inserts.map((item) => (item.id === pendId && ref ? { ...item, ref, placement } : item));

/**
 * The address of a library picture as it is written in the page's code: exactly one slash in front, whatever the library stored
 * ("/assets/images/x.jpg", "assets/images/x.jpg", "public/assets/images/x.jpg", "/public/assets/..."). Two slashes would be read by the
 * browser as another website's address.
 */
export const codePathOfImage = (image) => `/${String(image?.path || '').replace(/^\/+/, '').replace(/^public\//, '').replace(/^\/+/, '')}`;


/**
 * Whether the studio's own page-wide paste handler (a picture or a picture address pasted anywhere in the studio is added to the page)
 * may act on this paste. It must not while a window is open: that window (Replace this picture, a link box, the AI box) owns what is
 * pasted. Before, pasting into the Replace window also added the picture to the page behind it and had the AI place it there, and the
 * window itself never received it.
 */
export function studioMayTakePaste(event, doc = typeof document !== 'undefined' ? document : null) {
  if (!event || event.defaultPrevented) return false;
  const target = event.target;
  if (/^(INPUT|TEXTAREA)$/.test(target?.tagName || '') || target?.isContentEditable) return false;
  if (target?.closest && target.closest('[role="dialog"]')) return false;
  if (doc?.querySelector && doc.querySelector('[role="dialog"][aria-modal="true"]')) return false;
  return true;
}
