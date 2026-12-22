/**
 * Pictures for the planned sections, by what each section is for.
 *
 * The research finds photographs by kind ("hospital_building", "laboratory", "campus_buildings"; the kinds are chosen per organisation by
 * a model) and the section plan names what each section shows ("Hospital and clinical facilities"). Matching pictures to records by the
 * words of their captions (templateContentArchitecture.assignImages) leaves most sections without a picture: most research photographs
 * have no caption at all. Here a section that has none gets the unused photograph whose KIND matches its purpose: its title, purpose and
 * the topics and types of its records. Nothing names an organisation or an industry; a picture is never used twice, never a logo, never a
 * person for a section that is not about people, and never one whose source is not the organisation's own unless it was confirmed.
 */

const STOP = new Set(['and', 'the', 'with', 'from', 'that', 'this', 'their', 'about', 'other', 'more', 'some', 'page', 'section', 'what', 'which', 'general', 'image', 'photo', 'picture', 'pictures', 'photograph', 'photos', 'view', 'list', 'item', 'items', 'record', 'records', 'details', 'information', 'overview']);
const PEOPLE_KINDS = /\b(faculty|people|team|staff|leadership|leader|dean|principal|portrait|headshot|management|director|board)\b/;
const PERSON_TEXT = /\b(portrait|headshot|profile photo)\b/i;
const OWN_TIERS = new Set(['official', 'government', 'academic', 'owner', 'upload']);

/** Words of a text, lower case and singular, without filler ("Laboratories and research" -> laboratory, research). */
function stems(value) {
  return [...new Set((String(value || '').toLowerCase().replace(/[_-]+/g, ' ').match(/[a-z]{4,}/g) || [])
    .map((word) => word.replace(/ies$/, 'y').replace(/(?<=[^s])s$/, ''))
    .filter((word) => word.length >= 4 && !STOP.has(word)))];
}

/** What a section is for, as words: its title, purpose, and the types and topics of its records. */
function purposeOf(spec) {
  const records = spec.records || [];
  return new Set(stems([spec.title, spec.purpose, ...(spec.types || []), ...records.map((record) => `${record.type || ''} ${record.topic || ''}`)].join(' ')));
}

const isLogo = (image) => /\blogo\b/i.test(`${image.section || ''} ${image.alt || ''}`);
const isPerson = (image) => PEOPLE_KINDS.test(String(image.section || '').toLowerCase().replace(/_/g, ' ')) || PERSON_TEXT.test(`${image.alt || ''} ${image.caption || ''} ${image.note || ''}`);
const aboutPeople = (purpose) => [...purpose].some((word) => PEOPLE_KINDS.test(word) || word === 'person');
const pixels = (image) => (Number(image.width) || 0) * (Number(image.height) || 0);

/**
 * Whether a picture may illustrate a section of the organisation's page: a photograph from the organisation's own sources, or from
 * another source only when a check confirmed it shows this organisation (image.confirmed), large enough for a section.
 */
function eligible(image, { minLongSide = 800 } = {}) {
  if (!image || !image.url || image.valid === false || isLogo(image)) return false;
  if (Math.max(Number(image.width) || 0, Number(image.height) || 0) < minLongSide) return false;
  return OWN_TIERS.has(String(image.tier || '').toLowerCase()) || image.confirmed === true;
}

/** How well a picture fits a section: its kind's words in the section's purpose (strong), its caption's words (weak). */
function fit(image, purpose) {
  const kind = stems(image.section || '');
  const kindHits = kind.filter((word) => purpose.has(word)).length;
  const textHits = stems(`${image.alt || ''} ${image.caption || ''} ${image.note || ''} ${image.nearHeading || ''}`).filter((word) => purpose.has(word)).length;
  return { kindHits, textHits, score: kindHits * 3 + textHits };
}

const sameImage = (a, b) => a.url === b.url || (a.sha256 && a.sha256 === b.sha256);

/**
 * Gives each section without a picture the best unused picture for its purpose (one each). `sections` are the plan's specs (title,
 * purpose, types, records, images); `images` the researched pictures. Changes the specs in place and returns what it assigned:
 * [{ section, url, kind, score }].
 */
function assignByPurpose(sections = [], images = [], { minLongSide = 800, log = null } = {}) {
  const used = sections.flatMap((spec) => spec.images || []);
  const pool = images.filter((image) => eligible(image, { minLongSide }));
  const assigned = [];
  for (const spec of sections) {
    if (!spec || (spec.images || []).length || !(spec.records || []).length || !fitsLayout(spec)) continue;
    const purpose = purposeOf(spec);
    const people = aboutPeople(purpose);
    const best = pool
      .filter((image) => !used.some((item) => sameImage(item, image)) && (people || !isPerson(image)))
      .map((image) => ({ image, ...fit(image, purpose) }))
      .filter((item) => item.kindHits >= 1 || item.textHits >= 2)
      .sort((a, b) => b.score - a.score || Number(OWN_TIERS.has(String(b.image.tier))) - Number(OWN_TIERS.has(String(a.image.tier))) || (Number(b.image.relevance) || 0) - (Number(a.image.relevance) || 0) || pixels(b.image) - pixels(a.image))[0];
    if (!best) continue;
    const image = best.image;
    const picture = { url: image.url, alt: String(image.alt || image.caption || image.note || '').slice(0, 160), width: image.width || 0, height: image.height || 0, role: 'purpose', sourcePage: image.sourcePage || '', sourceHost: image.sourceHost || '', kind: image.section || '', tier: image.tier || '', license: image.license || null, sha256: image.sha256 || '' };
    spec.images = [...(spec.images || []), picture];
    used.push(picture);
    assigned.push({ section: spec.title, url: image.url, kind: image.section || '', score: best.score });
  }
  if (log && assigned.length) log(`[SECTION_PICTURES] ${assigned.length} section(s) given a picture by purpose: ${assigned.map((item) => `"${item.section}" <- ${item.kind}`).join(', ')}`);
  return assigned;
}

const PICTURE_LAYOUTS = { 'image-gallery': 4, 'portrait-grid': 12 };
// Layouts drawn without pictures (their recipe says so). A section planned with one of them shows no picture, unless the layout has a
// picture version (prose-editorial -> prose-split): then that version is used.
const NO_PICTURE = new Set(['name-list', 'text-columns', 'prose-editorial', 'profile-statement']);
// A list of facilities or places in text columns becomes the same list beside a large photograph when one fits it (image-led-split).
const WITH_PICTURE = { 'prose-editorial': 'prose-split', 'profile-statement': 'editorial-split', 'text-columns': 'image-led-split' };
const fitsLayout = (spec) => !spec.layout || !NO_PICTURE.has(spec.layout) || Boolean(WITH_PICTURE[spec.layout]);

/**
 * The pictures each planned section may show, before the writer sees them: only verified ones (eligible(): the organisation's own sources
 * or confirmed, large enough, not a logo), no portrait in a section that is not about people, and as many as its layout shows (a gallery
 * a few, a portrait grid one per person, any other layout one). A record whose picture is dropped loses it too. Then a section left
 * without a picture gets one by its purpose (assignByPurpose). `images` are the researched pictures with their tier and size.
 */
function curate(sections = [], images = [], { log = null } = {}) {
  const byUrl = new Map(images.filter((image) => image?.url).map((image) => [image.url, image]));
  const dropped = [];
  for (const spec of sections) {
    const purpose = purposeOf(spec);
    const people = aboutPeople(purpose);
    const kept = [];
    for (const picture of spec.images || []) {
      const source = { ...(byUrl.get(picture.url) || {}), ...picture, tier: picture.tier || byUrl.get(picture.url)?.tier, sha256: picture.sha256 || byUrl.get(picture.url)?.sha256 || '' };
      const reason = !eligible(source) ? (OWN_TIERS.has(String(source.tier || '').toLowerCase()) ? 'too small or a logo' : `not the organisation's own source (${source.sourceHost || source.tier || 'unknown'}) and not confirmed`)
        : (!people && (isPerson(source) || picture.role === 'portrait') ? 'a portrait in a section that is not about people'
          : (kept.some((item) => item.url === source.url || (item.sha256 && item.sha256 === source.sha256)) ? 'the same picture twice'
            // Matched to the section only by a few shared caption words (role "group"): kept when its kind or caption fits the purpose.
            : (picture.role === 'group' && fit(source, purpose).score < 1 ? 'its kind does not fit the section' : '')));
      if (reason) { dropped.push({ section: spec.title, url: picture.url, reason }); continue; }
      kept.push({ ...picture, tier: source.tier || '', sha256: source.sha256, sourcePage: source.sourcePage || picture.sourcePage || '', sourceHost: source.sourceHost || '', license: source.license || null, kind: source.section || picture.kind || '', retrievedAt: source.retrievedAt || '' });
    }
    const cap = !fitsLayout(spec) ? 0 : (PICTURE_LAYOUTS[spec.layout] || (people ? 12 : 1));
    for (const extra of kept.splice(cap)) dropped.push({ section: spec.title, url: extra.url, reason: cap ? `more than the ${cap} its layout shows` : `its layout (${spec.layout}) has no picture` });
    spec.images = kept;
    const keptUrls = new Set(kept.map((item) => item.url));
    for (const record of spec.records || []) if (record.image && !keptUrls.has(record.image.url)) delete record.image;
  }
  // A picture is used by one section only, across the page.
  const seen = [];
  for (const spec of sections) {
    spec.images = (spec.images || []).filter((picture) => { const twice = seen.some((item) => sameImage(item, picture)); if (twice) dropped.push({ section: spec.title, url: picture.url, reason: 'already used by another section' }); else seen.push(picture); return !twice; });
  }
  const added = assignByPurpose(sections, images, { log });
  for (const spec of sections) if ((spec.images || []).length && WITH_PICTURE[spec.layout]) spec.layout = WITH_PICTURE[spec.layout];
  if (log) log(`[SECTION_PICTURES] ${sections.filter((spec) => (spec.images || []).length).length} of ${sections.length} section(s) have a verified picture; ${dropped.length} planned picture(s) not given to the writer${dropped.length ? ` (${[...new Set(dropped.map((item) => item.reason))].join('; ')})` : ''}`);
  return { dropped, added };
}

const PICTURE_ONLY_LAYOUTS = new Set(['image-gallery', 'image-led-split', 'portrait-grid', 'editorial-split', 'prose-split']);

/**
 * Every section picture checked by `check(picture, spec)` -> { ok, reason } (a vision model: a real photograph that fits the section and
 * shows no other place; templateBrowserResearch.sectionPictureCheck). A rejected picture is removed and the section may get the next
 * best fit, checked the same way (at most `rounds` times). Fails closed: a check that errs rejects the picture. Returns { rejected, kept }.
 */
async function verify(sections = [], images = [], { check, log = null, rounds = 2, concurrency = 4, signal } = {}) {
  if (typeof check !== 'function') return { rejected: [], kept: [], skipped: true };
  const rejected = [];
  const refused = new Set();
  const verdicts = new Map();
  for (let round = 0; round <= rounds; round += 1) {
    const pending = sections.flatMap((spec) => (spec.images || []).filter((picture) => !verdicts.has(picture.url)).map((picture) => ({ spec, picture })));
    if (!pending.length) break;
    for (let index = 0; index < pending.length; index += concurrency) {
      signal?.throwIfAborted?.();
      await Promise.all(pending.slice(index, index + concurrency).map(async ({ spec, picture }) => {
        let verdict;
        try { verdict = await check(picture, spec); } catch (error) { verdict = { ok: false, reason: `the check failed (${String(error.message).slice(0, 80)})` }; }
        verdicts.set(picture.url, verdict || { ok: false, reason: 'no verdict' });
      }));
    }
    for (const spec of sections) {
      const before = spec.images || [];
      spec.images = before.filter((picture) => verdicts.get(picture.url)?.ok === true);
      for (const picture of before) {
        const verdict = verdicts.get(picture.url);
        if (verdict?.ok === true) { picture.verification = 'vision'; continue; }
        refused.add(picture.url);
        rejected.push({ section: spec.title, url: picture.url, reason: verdict?.reason || 'not checked' });
      }
      const kept = new Set(spec.images.map((picture) => picture.url));
      for (const record of spec.records || []) if (record.image && !kept.has(record.image.url)) delete record.image;
    }
    if (round < rounds) assignByPurpose(sections, images.filter((image) => !refused.has(image.url)));
  }
  // A picture added in the last round and never checked is not given to the writer.
  for (const spec of sections) spec.images = (spec.images || []).filter((picture) => verdicts.get(picture.url)?.ok === true);
  // A layout made of pictures is not kept for a section left without one (the layout loop chooses another).
  for (const spec of sections) if (!(spec.images || []).length && PICTURE_ONLY_LAYOUTS.has(spec.layout)) spec.layout = undefined;
  const kept = sections.flatMap((spec) => (spec.images || []).map((picture) => ({ section: spec.title, url: picture.url })));
  if (log) log(`[SECTION_PICTURES] vision check: ${kept.length} picture(s) confirmed, ${rejected.length} rejected${rejected.length ? ` (${rejected.slice(0, 6).map((item) => `"${item.section}": ${item.reason}`).join('; ')})` : ''}`);
  return { rejected, kept };
}

/**
 * Photos the change brings with it (the pictures made to replace the page's own, or uploaded without a place or note from the owner) are
 * part of the page plan, so the writer has ONE list of pictures per section instead of two that compete: each goes into the planned section
 * it suits that shows a picture and still has room (a section without a picture first, then the best fit for its purpose, then the
 * earliest: a photo that replaces the page's main picture belongs near the top). A portrait only goes to a section about people.
 * Changes the specs in place; returns [{ photo, section }] (a photo with no room stays with the writer's own photo rules).
 */
function placeAttached(sections = [], photos = []) {
  const out = [];
  for (const photo of photos) {
    if (!photo?.path || photo.kind === 'video' || photo.placement || photo.note) continue;
    // Already in the plan (a retry reuses the research and its plan): it keeps that section.
    const already = sections.find((spec) => (spec?.images || []).some((image) => image.url === photo.path));
    if (already) { out.push({ photo, section: already.title }); continue; }
    const image = { url: photo.path, alt: photo.caption || '', caption: photo.caption || '', section: (photo.tags || []).join(' ') };
    const person = isPerson(image) || (photo.height > photo.width * 1.15 && /\b(dr|prof|mr|ms|mrs)\b\.?/i.test(image.alt));
    let best = null;
    sections.forEach((spec, index) => {
      if (!spec || (spec.layout && NO_PICTURE.has(spec.layout))) return;
      const purpose = purposeOf(spec);
      if (person !== aboutPeople(purpose) && (person || PICTURE_LAYOUTS[spec.layout] === 12)) return;
      const have = (spec.images || []).length;
      if (have >= (PICTURE_LAYOUTS[spec.layout] || 1)) return;
      const rank = [have === 0 ? 1 : 0, fit(image, purpose).score, -index];
      if (!best || rank[0] > best.rank[0] || (rank[0] === best.rank[0] && (rank[1] > best.rank[1] || (rank[1] === best.rank[1] && rank[2] > best.rank[2])))) best = { spec, rank };
    });
    if (!best) continue;
    best.spec.images = [...(best.spec.images || []), { url: photo.path, alt: image.alt, role: 'attached', width: photo.width, height: photo.height }];
    out.push({ photo, section: best.spec.title });
  }
  return out;
}

module.exports = { assignByPurpose, curate, verify, eligible, purposeOf, fit, stems, isPerson, placeAttached };
