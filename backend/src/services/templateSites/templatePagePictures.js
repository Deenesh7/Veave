/**
 * Pictures made by the AI for ONE page or section edit ("add a photo of the campus to the hero", "put a picture above each programme").
 * The owner's words decide whether new pictures are wanted; a small planning call decides what each one shows, where it goes and its
 * shape; the image model (IMAGE_GENERATE_MODEL) makes them. They are then given to the page writer exactly like photos the owner
 * uploaded, so the same rules place them (in the section named) and the same checks prove every one of them is really on the page.
 */
const logger = require('../../utils/logger');

// Typos count ("generate all imag", "add iamges", "phtos", "pictur"): owners type fast.
const NOUN = '(?:ima?ge?s?|imgs?|iamge?s?|imgaes?|imagery|photos?|phots?|phtos?|fotos?|photographs?|pictures?|pictur|picutres?|pics?|illustrations?|visuals?|thumbnails?)';
const PICTURE_WORDS = new RegExp(`\\b${NOUN}\\b`, 'i');
// "remove the image", "no pictures", "without photos": the owner wants fewer pictures, not new ones.
const FEWER = new RegExp(`\\b(?:remove|delete|get rid of|take out|hide|without|no)\\s+(?:the\\s+|all\\s+|any\\s+|these\\s+|this\\s+)?(?:\\w+\\s+)?${NOUN}\\b`, 'i');
// "A picture for every course" on a page of 30 courses means 30 pictures: they are made as a queue (templateSiteImages), so the limit is
// only a guard against a runaway request, not a cap on what the owner asked for.
const maxPictures = () => { const value = Number.parseInt(process.env.PAGE_IMAGE_MAX, 10); return Number.isInteger(value) && value >= 0 ? value : 40; };
// A page rewritten for a new subject gets new pictures for its main spots (its old ones show the old subject). 0 turns that off.
const rewritePictures = () => { const value = Number.parseInt(process.env.PAGE_REWRITE_IMAGES, 10); return Number.isInteger(value) && value >= 0 ? Math.min(value, maxPictures()) : Math.min(4, maxPictures()); };
const ASPECTS = new Set(['16:9', '4:3', '1:1']);

/** Does the owner ask for pictures that do not exist yet (and attached none)? */
function wantsPictures(ownerWords, attachments = []) {
  const text = String(ownerWords || '');
  if (attachments.length || !maxPictures()) return false;
  return PICTURE_WORDS.test(text) && !FEWER.test(text);
}

const SYSTEM = `You plan the pictures an AI image model will make for ONE change to a page of a website.

Answer JSON only: {"pictures":[{"subject":string,"section":string,"record":string,"aspect":"16:9"|"4:3"|"1:1","alt":string,"replaces":number,"background":boolean}]}

Rules:
1. Plan a picture only for what the owner asks to ADD or REPLACE with a new picture. If the owner only wants pictures removed, moved or kept, or refers to photos already on the site, answer {"pictures":[]}.
2. One entry per picture the owner asked for ("a photo of the campus" is one; "a picture on each programme card" is one per card, at most MAX). Never more than MAX.
3. "subject" describes a real photograph for this website in plain words (what is in it, the setting), for example "medical students in a bright anatomy lab". No text, logos, crests, emblems, signs, certificates or recognisable people in it; never the organisation's logo or name, even when the owner names the organisation (show a scene of it instead).
4. "section" is the name of the section of the page it belongs to, copied from SECTIONS ("" when the owner named no place).
5. "aspect": 16:9 for a hero or a wide banner, 4:3 for a card or a picture beside text, 1:1 for a square tile or a portrait-style picture.
6. "alt" is the alt text for the picture on the page (one short sentence).
7. When RECORDS are listed, the section shows one card per record. A picture for "all", "every" or "each" card (or for the cards in general) is one picture PER RECORD, each showing that record's own subject ("Pharmacology" -> "pharmacy students measuring medicines in a teaching lab"), with "record" set to the record's name exactly as listed. A picture for one named card has that record's name. Otherwise "record" is "".
8. "section" is the section named under SECTION when one is given.
9. PICTURES ON THE PAGE NOW lists what the page shows (pictures, card pictures and background videos), numbered. The picture for a card shows THAT card's subject made fitting for the website (a card "Harbor Coffee" on a medical college's site becomes a scene of the college that fits the card's place), aspect 4:3. "All images", "every picture", "the images", "generate images" or "new images" for the page means one NEW picture for EACH listed item (at most MAX), and "replaces" is that item's number. A background video counts: its new picture becomes that section's background ("background": true, aspect 16:9). A placeholder picture (slot-*, placeholder-*, hero.svg, card-*.svg) always counts. When the owner names one picture, plan only that one. 10. When the owner asks for a NEW section (for example cards of researched content) "with a suitable background image", plan exactly ONE picture for it: "background": true, aspect 16:9, "section" the new section's place, and a subject that is a real scene of what the section is about at the named organisation (for a university's research: its laboratories, research facilities or campus), never an invented unrelated scene such as a library or students at tables unless the owner or the research named it. "This picture" / "the image" with no picture named or selected: one new picture for EVERY listed picture that does not already show what the owner names (or only the main, first one when the owner names nothing new); never answer with no pictures because the owner did not say which. "replaces" is 0 for a picture that is added and replaces nothing.`;

function parseJson(text) {
  const raw = String(text || '').trim();
  try { return JSON.parse(raw.startsWith('{') ? raw : (raw.match(/\{[\s\S]*\}/) || [''])[0]); } catch { return null; }
}

function defaultAsk() {
  const openrouter = require('../ai/openrouterService');
  return async (messages, { signal, pictures = 8 } = {}) => {
    // Room for one entry per picture asked for (a plan of 30 cards was cut off at 1200 tokens).
    const result = await openrouter.generateCompletion(messages, { temperature: 0, max_tokens: Math.min(8000, 600 + 160 * pictures), response_format: false, reasoning: { effort: 'low', exclude: true }, timeout: 90000, signal });
    return { content: String(result?.content || ''), usage: result?.usage || null };
  };
}

/** What pictures to make: [{ subject, section, aspect, alt }] (empty when none are wanted or the plan cannot be made). */
/** The picture planner, or null when there is none (no injected planner and no model key). */
const plannerOf = (deps = {}) => deps.askPicturePlan || (process.env.OPENROUTER_API_KEY ? defaultAsk() : null);
/**
 * Whether pictures can be planned at all: a planner exists and the picture allowance (PAGE_IMAGE_MAX, or PAGE_REWRITE_IMAGES for a
 * rewrite) is above 0. When it is false planPictures plans nothing, so callers skip the work that only feeds the planner (rendering
 * the page to list its current pictures).
 */
function canPlan({ rewriteFor = '', deps = {} } = {}) {
  return Boolean(deps.askPicturePlan || process.env.OPENROUTER_API_KEY) && (rewriteFor ? rewritePictures() : maxPictures()) > 0;
}

async function planPictures({ ownerWords, page, sections = [], website = '', records = [], recordsPath = '', focus = '', rewriteFor = '', existing = [], wanted: wantedByIntent, action = '', unnamed = false, replaceAll = false, deps = {}, signal }) {
  if (!canPlan({ rewriteFor, deps })) return { pictures: [], usage: null };
  const ask = plannerOf(deps);
  const max = rewriteFor ? rewritePictures() : maxPictures();
  // A rewrite for a new subject does not name pictures, but every picture on the page shows the old subject: new ones are planned for it.
  const rewriteNote = rewriteFor ? `\n\nPAGE REWRITE: the page is being rewritten for ${rewriteFor}. Its current pictures belong to a different website, so they are all REPLACED with new ones. Plan one 16:9 picture for the hero / first section and one 4:3 picture for each other main section that should show a picture (about, facilities, programmes, services ...), at most ${max} in total, each showing what that section is about for ${rewriteFor}.` : '';
  const messages = [
    { role: 'system', content: SYSTEM.replace(/MAX/g, String(max)) },
    { role: 'user', content: `WEBSITE: ${website || 'this website'}\nPAGE: ${page.name} (${page.route})\nSECTIONS: ${sections.join('; ') || '(none listed)'}${focus ? `\nSECTION: ${focus}` : ''}${records.length ? `\nRECORDS (one card each, from ${recordsPath || 'the data file'}): ${records.join('; ')}` : ''}${existing.length ? `\nPICTURES ON THE PAGE NOW:\n${existing.map((item, index) => `${index + 1}. ${item.kind === 'video' ? 'background video' : item.kind === 'card' ? `the picture of the card "${item.record}" (a record of ${item.recordsPath})` : item.title ? `the picture of "${item.title}"` : 'picture'} ${item.src}${item.alt ? ` (alt "${item.alt}")` : ''}${item.section ? ` in the "${item.section}" section` : ''}`).join('\n')}` : ''}\n\nOWNER INSTRUCTION:\n${String(ownerWords).slice(0, 2500)}${rewriteNote}` }
  ];
  // Self-healing: the owner asked for pictures, so an empty or unreadable plan is asked for again, and then made without the model.
  // The NLU reading says whether pictures were asked for; the word rule only when there is no reading.
  const wanted = wantedByIntent !== undefined ? wantedByIntent : (rewriteFor || wantsPictures(ownerWords));
  let usage = null;
  let list = [];
  for (let attempt = 0; attempt < 2 && !list.length; attempt += 1) {
    try {
      const retry = attempt ? [...messages, { role: 'user', content: `The owner DID ask for new pictures. Plan at least one (one per listed picture when the owner means all of them, otherwise one for the main section${sections[0] ? ` "${sections[0]}"` : ''}). Answer the JSON only.` }] : messages;
      const answer = await ask(retry, { signal, pictures: Math.max(existing.length, records.length, 4) });
      usage = answer.usage || usage;
      const parsed = parseJson(answer.content);
      list = (Array.isArray(parsed?.pictures) ? parsed.pictures : []).filter((item) => String(item?.subject || '').trim().length >= 8);
    } catch (error) {
      if (signal?.aborted) throw error;
      logger.warn(`The pictures for the ${page.name} page could not be planned: ${error.message}`);
    }
    if (!wanted) break;
  }
  if (!list.length && wanted) list = fallbackPlan({ ownerWords, page, sections, existing, records, focus, website, rewriteFor, max });
  try {
    const pictures = list.slice(0, max).map((item) => ({
      subject: String(item?.subject || '').replace(/\s+/g, ' ').trim().slice(0, 300),
      section: sections.includes(String(item?.section || '').trim()) ? String(item.section).trim() : (focus || ''),
      record: records.includes(String(item?.record || '').trim()) ? String(item.record).trim() : (existing[Number(item?.replaces) - 1]?.record || ''),
      recordsPath: records.includes(String(item?.record || '').trim()) ? recordsPath : (existing[Number(item?.replaces) - 1]?.recordsPath || ''),
      aspect: ASPECTS.has(item?.aspect) ? item.aspect : '4:3',
      alt: String(item?.alt || item?.subject || '').replace(/\s+/g, ' ').trim().slice(0, 160),
      replaces: existing[Number(item?.replaces) - 1] || null,
      background: item?.background === true || existing[Number(item?.replaces) - 1]?.kind === 'video'
    })).map((item) => (item.background ? { ...item, aspect: '16:9', section: item.section || item.replaces?.section || '' } : item)).filter((item) => item.subject.length >= 8);
    return { pictures: action === 'replace' || rewriteFor || replaceAll ? asReplacements(pictures, { existing, unnamed: unnamed || Boolean(rewriteFor), replaceAll, ownerWords, website, max }) : pictures, usage };
  } catch (error) {
    if (signal?.aborted) throw error;
    logger.warn(`The pictures for the ${page.name} page could not be planned: ${error.message}`);
    return { pictures: [], usage: null };
  }
}

// The template's own art and neutral slots: pictures that do not show the website's subject yet.
const PLACEHOLDER = /(?:\.svg$|placeholder|\/slot-|\/(?:item|card|hero|about|feature|team|gallery)-?\d*\.[a-z]+$)/i;

/**
 * "Change this image" REPLACES pictures; it never adds one somewhere new. Every planned picture takes the place of a picture the page shows
 * (the one it names, otherwise the next placeholder, otherwise the next picture); one that has nothing left to replace is dropped. When the
 * owner named no particular picture, every placeholder picture of the page is replaced (they show nothing of the website yet).
 */
function asReplacements(pictures, { existing, unnamed, replaceAll = false, ownerWords, website, max }) {
  if (!existing.length) return pictures;
  const taken = new Set(pictures.map((item) => item.replaces).filter(Boolean));
  const order = [...existing.filter((item) => PLACEHOLDER.test(item.src)), ...existing.filter((item) => !PLACEHOLDER.test(item.src))];
  // Each picture takes the free picture of the page whose alt text it matches best (placeholders first), so a picture made for "bone marrow
  // transplant" lands where the page says bone marrow transplant, not in whichever slot is next.
  const wordsOf = (value) => new Set(String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((word) => word.length >= 4));
  const fit = (picture, candidate) => { const wanted = wordsOf(`${picture.alt || ''} ${picture.subject || ''}`); const have = wordsOf(`${candidate.alt || ''} ${candidate.section || ''}`); let n = 0; for (const word of have) if (wanted.has(word)) n += 1; return n; };
  const nextFree = (picture) => {
    const free = order.filter((candidate) => !taken.has(candidate));
    let item = free[0] || null;
    if (picture && free.length > 1) {
      const holders = free.filter((candidate) => PLACEHOLDER.test(candidate.src));
      const pool = holders.length ? holders : free;
      item = pool.reduce((top, candidate) => (fit(picture, candidate) > fit(picture, top) ? candidate : top), pool[0]);
    }
    if (item) taken.add(item);
    return item;
  };
  const out = [];
  for (const picture of pictures) {
    const replaces = picture.replaces || nextFree(picture);
    if (!replaces) continue;
    out.push({ ...picture, replaces, background: picture.background || replaces.kind === 'video', aspect: replaces.kind === 'computed' ? '4:3' : picture.aspect });
  }
  if (unnamed || replaceAll) {
    // The owner's own words name the subject (the reading added after them is not part of the name).
    const named = require('../ai/intentUnderstandingService').namedSubject(String(ownerWords || '').split('\n')[0]) || website || 'the website';
    // With a Google Drive link for the whole page (replaceAll) EVERY picture of the page is replaced, not only the placeholders: none is missed.
    for (const item of order.filter((candidate) => (replaceAll || PLACEHOLDER.test(candidate.src)) && !taken.has(candidate))) {
      if (out.length >= max) break;
      taken.add(item);
      const about = /^the card "/.test(item.alt || '') ? item.alt.replace(/^the card "|"$/g, '') : '';
      out.push({ subject: about ? `${about} at ${named}: a real, natural scene that shows it` : `${named}: a distinct, real-looking scene (picture ${out.length + 1}, each from a different place and angle)`, section: item.section || '', record: item.record || '', recordsPath: item.recordsPath || '', aspect: item.kind === 'video' ? '16:9' : '4:3', alt: about ? `${about} at ${named}` : named, replaces: item, background: item.kind === 'video' });
    }
  }
  return out;
}

/**
 * The plan made without the model, when the owner asked for pictures but no usable plan came back: one picture for every picture the
 * page shows (they are replaced), or for each listed card, or else one for the main section. The subject is what the owner named.
 */
function fallbackPlan({ ownerWords, page, sections = [], existing = [], records = [], focus = '', website = '', rewriteFor = '', max }) {
  const named = rewriteFor || require('../ai/intentUnderstandingService').namedSubject(String(ownerWords || '')) || website || page.name;
  const about = (what) => `${what} at ${named}, a natural, real-looking scene`.replace(/\s+/g, ' ');
  if (existing.length) {
    return existing.slice(0, max).map((item, index) => ({
      // A card's own name belongs to the old website ("Harbor Coffee"): its picture is a distinct scene of what the owner named.
      subject: item.kind === 'card'
        ? `${named}: a distinct, real-looking scene for one of the page's cards (scene ${index + 1} of ${Math.min(existing.length, max)}, each from a different place and angle)`
        : about(item.alt && !/placeholder|slot|preview/i.test(item.alt) ? item.alt : (index === 0 ? 'the main building and its surroundings' : `daily life in ${item.section || 'the main section'}`)),
      section: item.section || focus || '', aspect: item.kind === 'card' ? '4:3' : (item.kind === 'video' || index === 0 ? '16:9' : '4:3'), alt: item.alt || `${named}`, replaces: index + 1, background: item.kind === 'video'
    }));
  }
  if (records.length) return records.slice(0, max).map((record) => ({ subject: about(record), section: focus || sections[0] || '', record, aspect: '4:3', alt: `${record} at ${named}` }));
  return [{ subject: about('the place and the people who work there'), section: focus || sections[0] || '', aspect: '16:9', alt: `${named}`, replaces: 0 }];
}

const slug = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'picture';

/**
 * The planned pictures as entries for generateSiteImages (one file each, named after the page, the subject and the job), and, once made,
 * as attachments for the page writer (placed in their section, with their alt text).
 */
const entriesFor = (pictures, page, jobId) => pictures.map((item, index) => ({ key: `${slug(page.name)}-${slug(item.record || item.subject)}-${String(jobId).slice(-6)}-${index + 1}`, page: page.route, subject: item.subject, aspect: item.aspect, alt: item.alt, section: item.section, record: item.record || '', recordsPath: item.recordsPath || '', replaces: item.replaces || null, background: Boolean(item.background), status: 'pending' }));
const escapeXml = (value) => String(value || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const SIZES = { '16:9': [1600, 900], '4:3': [1200, 900], '1:1': [1000, 1000] };

/**
 * A neutral picture slot for a picture that could not be made (provider error, no credits, picture generation switched off): a soft
 * gradient with a landscape icon and the subject written on it, in the shape that was asked for. The page uses it exactly where the
 * picture was wanted, so the layout is right and the owner can swap in a real photo later with the image button.
 */
function placeholderFile(entry) {
  const [width, height] = SIZES[entry.aspect] || SIZES['4:3'];
  const subject = escapeXml(String(entry.subject || entry.alt || 'Picture').slice(0, 70));
  const cx = width / 2;
  const cy = height / 2;
  const unit = Math.min(width, height) / 10;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${subject}"><title>${subject}</title><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#E7E2D6"/><stop offset="1" stop-color="#CFC8B6"/></linearGradient></defs><rect width="${width}" height="${height}" fill="url(#g)"/><g fill="none" stroke="#8F8878" stroke-width="${Math.max(4, unit / 8)}" stroke-linecap="round" stroke-linejoin="round" transform="translate(${cx - unit * 1.5} ${cy - unit * 1.6})"><rect x="0" y="0" width="${unit * 3}" height="${unit * 2.2}" rx="${unit / 5}"/><circle cx="${unit * 0.9}" cy="${unit * 0.8}" r="${unit * 0.28}"/><path d="M0 ${unit * 1.9} L${unit * 1.0} ${unit * 1.2} L${unit * 1.8} ${unit * 1.7} L${unit * 2.3} ${unit * 1.3} L${unit * 3} ${unit * 1.9}"/></g><text x="${cx}" y="${cy + unit * 1.6}" text-anchor="middle" font-family="system-ui,Arial,sans-serif" font-size="${Math.round(unit * 0.42)}" fill="#6B6557">${subject}</text></svg>`;
  return { path: `public/images/placeholder-${entry.key}.svg`, content: svg, language: 'svg', encoding: 'utf8' };
}

const asAttachments = (entries) => entries.filter((entry) => entry.status === 'ready' && entry.path).map((entry) => ({
  path: entry.path, name: entry.alt || entry.subject, kind: 'image', mime: entry.placeholder ? 'image/svg+xml' : 'image/jpeg', width: entry.width || 0, height: entry.height || 0, alt: entry.alt, caption: entry.subject, tags: [],
  placement: entry.section ? `section:${entry.section}` : (entry.background ? 'background' : ''), record: entry.record || '', recordsPath: entry.recordsPath || '',
  replaces: entry.replaces?.src || '', replacesKind: entry.replaces?.kind || '',
  ...(entry.replaces?.kind === 'occurrence' ? { replacesFile: entry.replaces.file, replacesStart: entry.replaces.start, replacesEnd: entry.replaces.end } : {}),
  ...(entry.replaces?.kind === 'computed' ? { replacesExpression: entry.replaces.expression, replacesIndexVar: entry.replaces.indexVar, replacesN: entry.replaces.n, replacesOffset: entry.replaces.offset } : {}),
  note: `${entry.placeholder
    ? `PLACEHOLDER: the real picture (${entry.subject}) could not be made, so this neutral placeholder stands in for it. Use it exactly where that picture was asked for${entry.record ? `, as the picture field (image) of the record "${entry.record}" of ${entry.recordsPath || 'its data file'}` : (entry.section ? `, in the "${entry.section}" section` : '')}, with alt="${String(entry.alt || '').replace(/"/g, "'")}". Keep the layout exactly as it would be with the real picture.`
    : entry.record
    ? `Made for the record "${entry.record}" of ${entry.recordsPath || 'its data file'} (${entry.subject}). Set THAT record's picture field (image) to this path, so its card shows it; alt="${String(entry.alt || '').replace(/"/g, "'")}". If ${entry.recordsPath || 'that data file'} is not under FILES YOU MAY CHANGE (other pages share it), give this page its OWN copy of those records in a NEW file under src/data/ (same fields, this picture for that record), import it in this page instead, and leave the shared file exactly as it is.`
    : `Made for this change: ${entry.subject}. Use alt="${String(entry.alt || '').replace(/"/g, "'")}"${entry.section ? `, in the "${entry.section}" section` : ', where the instruction asks for it'}.${entry.replacesOld ? ' It REPLACES the old picture there (the page\'s old pictures show a different website\'s subject); put it where that old picture was, keeping the same frame.' : ''}`}${replacing(entry)}`
}));

/** What a planned picture takes the place of: the exact element, so nothing old is left next to it. */
function replacing(entry) {
  const old = entry.replaces;
  if (old?.kind === 'video') return ` It REPLACES the background video ${old.src}${old.section ? ` of the "${old.section}" section` : ''}: delete that <video> element completely and use this picture as the section's BACKGROUND instead (see BACKGROUND PHOTOS), with its readability overlay, so the old video no longer shows.`;
  if (old?.src) return ` It REPLACES the picture ${old.src}${old.alt ? ` (alt "${String(old.alt).replace(/"/g, "'")}")` : ''}: put this path in that exact <img> (or data field) instead of the old one, keeping its frame and classes${entry.background ? ', as that section\'s BACKGROUND' : ''}.`;
  if (entry.background) return ' Use it as the section\'s BACKGROUND (see BACKGROUND PHOTOS).';
  return '';
}

module.exports = { wantsPictures, canPlan, planPictures, fallbackPlan, entriesFor, asAttachments, placeholderFile, maxPictures, rewritePictures, SYSTEM };
