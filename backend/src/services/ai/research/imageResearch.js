/**
 * Image research records: what the research browser found, how it is shown for review, and what the owner approved.
 *
 *   buildRecords      discovered (inspected, valid) pictures -> review records (category, verification, recommended website section) + stored bytes
 *   recommend         which website section each picture belongs to, from what it shows and its shape (a person's portrait never goes to the hero)
 *   autoSelection     the approval made without the owner (automatic mode, or when the review is not answered in time): relevance-validated pictures only
 *   normalizeDecision checks an owner's selection and section mapping
 *   approvedAssets    the approved pictures as project assets (the same shape the rest of the generation pipeline uses), marked userApproved
 *   mapToPlan         places the approved pictures in the sections of the page plan, by the website section each was approved for
 * Nothing here searches or invents: every record is a picture that was downloaded, decoded and judged by the browser research.
 */
const { createHash } = require('node:crypto');
const sharp = require('sharp');
const JobImageAsset = require('../../../models/JobImageAsset');
const { averageHash } = require('../images/imageVerification');
const processing = require('../images/processing');

const CATEGORIES = [
  { id: 'campus', label: 'Campus and Buildings' },
  { id: 'hospital', label: 'Hospital Infrastructure' },
  { id: 'laboratory', label: 'Laboratories' },
  { id: 'faculty', label: 'Faculty and Leadership' },
  { id: 'events', label: 'Events and Activities' },
  { id: 'research', label: 'Research Facilities' },
  { id: 'logo', label: 'Logo' },
  { id: 'other', label: 'Other organisation photographs' }
];

// The sections of a website a picture can be assigned to (the owner may also name the section in the review).
const SECTION_OPTIONS = [
  { id: 'hero', label: 'Hero' }, { id: 'about', label: 'About' }, { id: 'infrastructure', label: 'Infrastructure and campus' }, { id: 'facilities', label: 'Hospital / facilities' },
  { id: 'laboratories', label: 'Laboratories' }, { id: 'programs', label: 'Programmes and services' }, { id: 'faculty', label: 'Faculty and leadership' }, { id: 'achievements', label: 'Achievements' },
  { id: 'events', label: 'Events and activities' }, { id: 'research', label: 'Research' }, { id: 'gallery', label: 'Gallery' }, { id: 'logo', label: 'Logo (header and footer)' }, { id: 'contact', label: 'Contact' }
];
const SECTION_IDS = new Set(SECTION_OPTIONS.map((section) => section.id));

const CATEGORY_OF_SECTION = { logo: 'logo', campus: 'campus', building: 'campus', hero: 'campus', infrastructure: 'campus', classroom: 'campus', library: 'campus', hospital: 'hospital', laboratory: 'laboratory', faculty: 'faculty', people: 'faculty', team: 'faculty', event: 'events', research: 'research' };
const categoryOf = (section) => CATEGORY_OF_SECTION[String(section || '').toLowerCase()] || 'other';

// The sections every organisation's website has a picture for. A section without an approved real photograph is reported as MISSING (never filled silently).
const CORE_SECTIONS = ['hero', 'about'];
/** Core sections that have no selected photograph: [{ section, label }]. `selected` are the selected ids, `mappings` { id: section }. */
function missingSections(records, selected = [], mappings = {}) {
  const have = new Set(selected.filter((id) => records.some((record) => record.id === id)).map((id) => mappings[id] || records.find((record) => record.id === id)?.recommendedSection));
  return CORE_SECTIONS.filter((section) => !have.has(section)).map((section) => ({ section, label: SECTION_OPTIONS.find((option) => option.id === section)?.label || section }));
}

// Sections a picture of people must never be placed in automatically (and that the server refuses as a mapping).
const NO_PEOPLE = new Set(['hero', 'about', 'logo', 'infrastructure', 'facilities', 'laboratories', 'research']);

const idOf = (sha256) => `img-${String(sha256).slice(0, 12)}`;

/** official = the organisation's own (or a government / academic) page; third-party = another page that names the organisation; else unverified. */
function verificationOf(item) {
  if (['official', 'government', 'academic'].includes(item.tier) && (item.relevance || 0) >= 40) return 'official';
  if (item.ownership === 'third-party-source' || (['reference', 'news'].includes(item.tier) && (item.relevance || 0) >= 55)) return 'third-party';
  if (['official', 'government', 'academic'].includes(item.tier)) return 'official';
  return 'unverified';
}

/** The recommended section of each record. Pure: records in, a map { id: section } out. */
function recommend(records) {
  const out = {};
  const wide = (record) => record.width && record.height && record.width / record.height >= 1.3;
  const ranked = (list) => [...list].sort((a, b) => (b.relevance || 0) - (a.relevance || 0));
  const campus = ranked(records.filter((record) => record.category === 'campus' && record.verification !== 'unverified'));
  const hero = campus.find(wide) || null;
  const aboutPool = campus.filter((record) => record !== hero);
  for (const record of records) {
    switch (record.category) {
      case 'logo': out[record.id] = 'logo'; break;
      case 'campus': out[record.id] = record === hero ? 'hero' : (record === aboutPool[0] ? 'about' : (aboutPool.indexOf(record) === 1 ? 'infrastructure' : 'gallery')); break;
      case 'hospital': out[record.id] = 'facilities'; break;
      case 'laboratory': out[record.id] = 'laboratories'; break;
      case 'faculty': out[record.id] = 'faculty'; break;
      case 'events': out[record.id] = 'events'; break;
      case 'research': out[record.id] = 'research'; break;
      default: out[record.id] = 'gallery';
    }
  }
  return out;
}

/** The mapping the owner asked for, checked. Returns { selected: [{ id, section }], mappings, errors }. */
function normalizeDecision(records, selection = []) {
  const byId = new Map(records.map((record) => [record.id, record]));
  const selected = [];
  const errors = [];
  const seen = new Set();
  for (const item of Array.isArray(selection) ? selection : []) {
    const record = byId.get(String(item?.id || ''));
    if (!record) { errors.push(`The picture ${String(item?.id || '').slice(0, 30)} is not part of this research.`); continue; }
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    const section = SECTION_IDS.has(item.section) ? item.section : (record.recommendedSection || 'gallery');
    if (record.category === 'faculty' && NO_PEOPLE.has(section)) { errors.push(`A photograph of a person cannot be used for the "${section}" section (${record.alt || record.id}). Choose the faculty or gallery section for it.`); continue; }
    selected.push({ id: record.id, section });
  }
  return { selected, mappings: Object.fromEntries(selected.map((item) => [item.id, item.section])), errors };
}

/** Automatic approval: validated pictures only, the recommended section each, a sensible number per section. */
function autoSelection(records, { minRelevance = 55 } = {}) {
  const limits = { hero: 1, logo: 1, about: 2, gallery: 4 };
  const used = new Map();
  const selected = [];
  for (const record of [...records].sort((a, b) => (b.relevance || 0) - (a.relevance || 0))) {
    if (record.verification === 'unverified' || (record.relevance || 0) < minRelevance) continue;
    const section = record.recommendedSection || 'gallery';
    if (record.category === 'faculty' && NO_PEOPLE.has(section)) continue;
    const count = used.get(section) || 0;
    if (count >= (limits[section] || 3)) continue;
    used.set(section, count + 1);
    selected.push({ id: record.id, section });
  }
  return selected;
}

const thumbOf = (buffer) => sharp(buffer).rotate().resize({ width: 480, height: 360, fit: 'inside', withoutEnlargement: true }).webp({ quality: 72 }).toBuffer();

/** Stores one picture: the ORIGINAL bytes untouched, plus a small preview. Returns its identity. */
async function storePicture(jobId, buffer) {
  const meta = await processing.extractMetadata(buffer);
  const thumb = await thumbOf(buffer);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const id = idOf(sha256);
  const hash = await averageHash(thumb).catch(() => '');
  const mime = `image/${meta.format === 'jpeg' ? 'jpeg' : meta.format}`;
  await JobImageAsset.updateOne({ jobId, imageId: id }, { $set: { mime, thumb, full: buffer, sha256, hash } }, { upsert: true });
  return { id, sha256, hash, width: meta.width, height: meta.height, bytes: buffer.length, format: meta.format, hasAlpha: meta.hasAlpha };
}

const loadOriginal = async (jobId, imageId) => {
  const row = await JobImageAsset.findOne({ jobId, imageId }, { full: 1 }).lean();
  return row ? Buffer.from(row.full.buffer || row.full) : null;
};

/**
 * Processes one record for the section it is meant for (provisional target: the section's usual layout; the real layout is applied after the
 * page plan exists). Stores a preview of the result and returns the record's processing fields. Never touches the original.
 */
async function processRecord(jobId, record, { section = record.recommendedSection, fit = record.fit || 'auto', focal = record.focal || null, vision = null } = {}) {
  const original = await loadOriginal(jobId, record.id);
  if (!original) throw new Error('The original picture is no longer available.');
  const result = await processing.processImage({ buffer: original, id: record.id, approvedFor: section || 'gallery', strategy: fit === 'auto' ? 'auto' : fit, focal, vision });
  const preview = (result.variants.find((variant) => variant.width >= 700 && variant.width <= 1000) || result.main).buffer;
  await JobImageAsset.updateOne({ jobId, imageId: record.id }, { $set: { processed: preview } });
  return { fit: fit || 'auto', focal: result.subject.manual ? { x: result.focal.x, y: result.focal.y } : null, processed: { ...result.summary, forSection: section || 'gallery', provisional: true, at: new Date().toISOString() } };
}

/**
 * @param discovered  [{ url, buffer, sourcePage, sourceHost, tier, alt, caption, note, title, section, format, relevance, relevanceEvidence, license, ownership, valid }]
 * @param selectedUrls  addresses the research agent itself chose (they start selected)
 * @returns review records (no bytes), best first
 */
async function buildRecords(jobId, discovered, { selectedUrls = new Set(), existing = [] } = {}) {
  const records = [];
  const known = new Set(existing.map((record) => record.sha256));
  for (const item of discovered) {
    if (!item.valid || !item.buffer) continue;
    let stored;
    try { stored = await storePicture(jobId, item.buffer); } catch { continue; }
    if (known.has(stored.sha256) || records.some((record) => record.sha256 === stored.sha256)) continue;
    const category = categoryOf(item.section);
    records.push({
      id: stored.id, sha256: stored.sha256, hash: stored.hash, url: item.url, sourcePage: item.sourcePage || '', sourceHost: item.sourceHost || '', alt: item.alt || item.caption || item.title || '',
      title: item.note || item.caption || item.alt || item.title || '', width: stored.width, height: stored.height, originalWidth: item.width, originalHeight: item.height, format: item.format || '',
      relevance: item.relevance || 0, relevanceEvidence: item.relevanceEvidence || [], intendedSection: item.section || '', category, license: item.license || { status: 'unknown', detail: '' },
      tier: item.tier || '', ownership: item.ownership || '', verification: verificationOf(item), origin: 'research', selected: selectedUrls.has(item.url), validatedAt: new Date().toISOString()
    });
  }
  const sorted = records.sort((a, b) => (b.relevance || 0) - (a.relevance || 0));
  const all = [...existing, ...sorted];
  const recommended = recommend(all);
  for (const record of sorted) record.recommendedSection = recommended[record.id];
  // Each picture is processed for the place it is recommended for, so the review shows what the website would really use.
  for (const record of sorted) {
    try { Object.assign(record, await processRecord(jobId, record)); } catch (error) { record.processed = { error: String(error.message).slice(0, 160), quality: { level: 'rejected', label: String(error.message).slice(0, 120) } }; }
  }
  return sorted;
}

/** A picture the owner uploaded during the review (validated like any other: it must decode and be big enough). */
async function recordFromUpload(jobId, buffer, { name = '', section = 'gallery', organization = '' } = {}) {
  const meta = await sharp(buffer, { failOn: 'error', limitInputPixels: 120_000_000 }).metadata().catch(() => null);
  if (!meta || !meta.width || !meta.height) throw new Error('The file is not a readable image.');
  if (Math.min(meta.width, meta.height) < 200) throw new Error('The picture is too small to use (at least 200 pixels on the short side).');
  const stored = await storePicture(jobId, buffer);
  const sec = SECTION_IDS.has(section) ? section : 'gallery';
  const record = {
    id: stored.id, sha256: stored.sha256, hash: stored.hash, url: '', sourcePage: '', sourceHost: 'uploaded by you', alt: String(name || 'Uploaded picture').replace(/\.[a-z0-9]+$/i, '').slice(0, 120), title: String(name || 'Uploaded picture').slice(0, 120),
    width: stored.width, height: stored.height, format: meta.format || '', relevance: 100, relevanceEvidence: [`uploaded by the owner${organization ? ` for ${organization}` : ''}`], intendedSection: sec,
    category: sec === 'logo' ? 'logo' : categoryOf(sec === 'faculty' ? 'faculty' : sec), license: { status: 'owner-provided', detail: 'Provided by the website owner.' }, tier: 'owner', ownership: 'owner', verification: 'owner-provided',
    origin: 'upload', selected: true, recommendedSection: sec, validatedAt: new Date().toISOString()
  };
  try { Object.assign(record, await processRecord(jobId, record, { section: sec })); } catch (error) { record.processed = { error: String(error.message).slice(0, 160), quality: { level: 'rejected', label: String(error.message).slice(0, 120) } }; }
  return record;
}

const slugOf = (value) => String(value || 'organisation').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'organisation';

/**
 * The project asset for one processed picture: the same shape the rest of the generation pipeline uses for a verified picture, plus
 * everything the page needs to show it well (its proportion, a srcset of sizes, where to anchor it, whether to load it first) and
 * the record of what was done to it. The original is referenced by its image id only; it is never part of the website's files.
 */
function assetFromProcessed({ record, result, section, organisation, index, files = [] }) {
  const id = `approved-${slugOf(organisation)}-${String(index).padStart(2, '0')}`;
  const base = `/assets/images`;
  // The file names were chosen with a placeholder id; the variants are renamed to this asset's id.
  const variants = result.variants.map((variant) => ({ ...variant, name: variant.name.replace(/^[^.]*?(?=(?:-\d+)?\.[a-z]+$)/, id), path: `${base}/${variant.name.replace(/^[^.]*?(?=(?:-\d+)?\.[a-z]+$)/, id)}` }));
  const main = variants.find((variant) => variant.main) || variants[variants.length - 1];
  const srcset = variants.map((variant) => `${variant.path} ${variant.width}w`).join(', ');
  const logo = section === 'logo';
  const person = record.category === 'faculty';
  const alt = (record.origin === 'upload' || record.verification === 'official' ? (record.title || record.alt) : `${record.title || record.alt} (photo from ${record.sourceHost})`).slice(0, 200);
  const asset = {
    id, kind: 'entity', pictureKind: logo ? 'logo' : (person ? 'portrait' : 'photo'), entity: organisation || 'Organisation', entityType: 'organization', entityRole: undefined, page: null, route: null, section: null, sectionId: null,
    category: logo ? 'logo' : (person ? 'team' : 'feature'), aspect: `${main.width}/${main.height}`, hero: section === 'hero', generic: false, alt, path: `public${main.path}`, publicPath: main.path, mime: 'image/webp', width: main.width, height: main.height,
    bytes: main.bytes, sha256: createHash('sha256').update(main.buffer).digest('hex'), hash: record.hash || '', sourceUrl: record.url || `upload:${record.id}`, sourcePage: record.sourcePage || null, provider: record.sourceHost || 'web', creator: '',
    license: record.license?.detail || 'as published by the source site', licenseStatus: record.license?.status, licenseUrl: '', query: organisation, identity: { level: record.verification === 'unverified' ? 'medium' : 'high', tier: record.tier, host: record.sourceHost, via: [record.origin === 'upload' ? 'uploaded by the owner' : 'approved by the owner after research'] },
    status: 'verified', storage: 'pending_commit', url: main.path,
    researchSection: section, userApproved: true, imageId: record.id, relevance: record.relevance, verification: record.verification,
    srcset, sizes: result.sizes, objectPosition: result.objectPosition, fit: result.strategy, loading: result.target.priority ? 'eager' : 'lazy', fetchPriority: result.target.priority ? 'high' : 'auto', background: result.background || null,
    variants: variants.map((variant) => ({ path: variant.path, width: variant.width, height: variant.height, bytes: variant.bytes })),
    processing: { ...result.summary, forSection: section, provisional: false, role: result.target.role, layout: result.target.layout }
  };
  const written = variants.map((variant) => ({ path: `public${variant.path}`, content: variant.buffer.toString('base64'), language: 'binary', encoding: 'base64' }));
  return { asset, files: written, rejected: result.rating.level === 'rejected' ? result.issues.join('; ') : '' };
}

/** The approved pictures as project assets, processed for the section each was approved for (the owner's fit and focal point are used). */
async function approvedAssets(jobId, records, selected, { organization = '', vision = null } = {}) {
  const byId = new Map(records.map((record) => [record.id, record]));
  const wanted = selected.map((item) => ({ ...item, record: byId.get(item.id) })).filter((item) => item.record);
  const assets = [];
  const files = [];
  const rejected = [];
  let index = 0;
  for (const item of wanted) {
    const original = await loadOriginal(jobId, item.id);
    if (!original) continue;
    try {
      const result = await processing.processImage({ buffer: original, id: 'tmp', approvedFor: item.section, strategy: item.record.fit && item.record.fit !== 'auto' ? item.record.fit : 'auto', focal: item.record.focal || null, vision });
      index += 1;
      const built = assetFromProcessed({ record: item.record, result, section: item.section, organisation: organization, index });
      if (built.rejected) { rejected.push({ id: item.id, reason: built.rejected }); index -= 1; continue; }
      assets.push(built.asset); files.push(...built.files);
    } catch (error) { rejected.push({ id: item.id, reason: String(error.message).slice(0, 160) }); }
  }
  return { assets, files, rejected };
}

/**
 * After the page plan exists, every approved picture is processed again for the section it really went to (the layout decides the frame and
 * the width), from the original, with the owner's fit and focal point. Returns { assets, files } with the pictures that could not be made good
 * enough for their place left out (reported in `rejected`).
 */
async function refineForPlan(jobId, assets, records, { organization = '', vision = null } = {}) {
  const byId = new Map(records.map((record) => [record.id, record]));
  const out = { assets: [], files: [], rejected: [], changed: [] };
  let index = 0;
  for (const asset of assets) {
    const record = byId.get(asset.imageId);
    if (!record || !asset.userApproved) { out.assets.push(asset); continue; }
    const layout = asset.sectionLayout || null;
    const original = await loadOriginal(jobId, asset.imageId);
    if (!original) { out.assets.push(asset); continue; }
    try {
      const result = await processing.processImage({ buffer: original, id: 'tmp', layout, approvedFor: asset.researchSection, strategy: record.fit && record.fit !== 'auto' ? record.fit : 'auto', focal: record.focal || null, vision });
      index += 1;
      const built = assetFromProcessed({ record, result, section: asset.researchSection, organisation: organization, index });
      if (built.rejected) { out.rejected.push({ id: asset.imageId, reason: built.rejected }); index -= 1; continue; }
      Object.assign(built.asset, { page: asset.page, route: asset.route, section: asset.section, sectionId: asset.sectionId, sectionLayout: asset.sectionLayout, hero: asset.hero, entityRole: asset.entityRole });
      out.assets.push(built.asset); out.files.push(...built.files);
      out.changed.push({ id: built.asset.id, from: `${asset.width}x${asset.height}`, to: `${built.asset.width}x${built.asset.height}`, strategy: built.asset.fit, layout: layout || 'default' });
    } catch (error) { out.rejected.push({ id: asset.imageId, reason: String(error.message).slice(0, 160) }); }
  }
  return out;
}

const WORDS = {
  hero: /\b(hero|home|landing|welcome|banner)\b/i, about: /\b(about|overview|story|history|who we are|introduc|mission|vision|why)\b/i, infrastructure: /\b(infrastructure|campus|facilit|premises|building|grounds|amenit)\b/i,
  facilities: /\b(hospital|clinic|facilit|care|ward|patient)\b/i, laboratories: /\b(laborator|labs?|equipment|practical)\b/i, programs: /\b(program|course|service|department|academic|offering|product|menu)\b/i,
  faculty: /\b(faculty|staff|team|leadership|people|teachers|doctors|management|board|director)\b/i, achievements: /\b(achievement|award|ranking|accredit|recogni|milestone|honou?r)\b/i,
  events: /\b(event|news|activit|student life|celebrat|festival|conference|seminar)\b/i, research: /\b(research|publication|innovation|study|studies)\b/i, gallery: /\b(gallery|photos?|life|moments)\b/i, contact: /\b(contact|visit|find us|location|reach)\b/i
};

/**
 * Places the approved pictures in the sections of the page plan. A picture goes to the section that matches the website section it was
 * approved for (by the section's page, heading and purpose); when none matches it goes to a gallery section, then to the home page gallery.
 * Returns the assets with page / route / section / sectionId set (a picture that cannot be placed anywhere keeps no section and is reported).
 */
function mapToPlan(plan, assets, { layouts = {} } = {}) {
  const sections = plan.pages.flatMap((page) => page.sections.map((section) => ({ page, section })));
  const text = ({ page, section }) => `${page.name} ${page.route} ${section.heading || ''} ${section.purpose || ''} ${section.summary || ''} ${section.layout || ''}`;
  const used = new Map();
  const capacity = ({ section }) => Math.max(1, (layouts[section.layout]?.images?.[1]) ?? 2);
  const unplaced = [];
  const place = (asset, slot) => { asset.page = slot.page.name; asset.route = slot.page.route; asset.section = slot.section.heading || slot.section.id; asset.sectionId = slot.section.id; asset.sectionLayout = slot.section.layout; used.set(slot.section.id, (used.get(slot.section.id) || 0) + 1); };
  const ordered = [...assets].sort((a, b) => (a.researchSection === 'hero' ? -1 : 0) - (b.researchSection === 'hero' ? -1 : 0));
  for (const asset of ordered) {
    if (asset.pictureKind === 'logo' || asset.researchSection === 'logo') continue;
    const wanted = asset.researchSection || 'gallery';
    const hits = (pattern, value) => (String(value || '').match(new RegExp(pattern.source, 'gi')) || []).length;
    // The section that best matches what the picture was approved for: its heading counts most, then its page, then its purpose.
    const score = (slot) => hits(WORDS[wanted], slot.section.heading) * 3 + hits(WORDS[wanted], `${slot.page.name} ${slot.page.route}`) * 2 + hits(WORDS[wanted], `${slot.section.purpose || ''} ${slot.section.summary || ''}`);
    let candidates;
    if (wanted === 'hero') {
      const home = plan.pages[0];
      candidates = sections.filter((slot) => slot.page === home && (/hero|banner/.test(slot.section.layout) || slot.section === home.sections[0]));
    } else {
      candidates = sections.filter((slot) => WORDS[wanted] && score(slot) > 0 && !/hero/.test(slot.section.layout)).sort((a, b) => score(b) - score(a));
    }
    candidates = candidates.filter((slot) => (used.get(slot.section.id) || 0) < capacity(slot));
    // A photograph of a person only ever goes to a section about people: with no such section it is not placed (it stays in the owner's library of approved pictures).
    const person = asset.pictureKind === 'portrait' || wanted === 'faculty';
    if (!candidates.length && wanted !== 'gallery' && !person) candidates = sections.filter((slot) => /gallery/.test(slot.section.layout) && (used.get(slot.section.id) || 0) < capacity(slot));
    if (!candidates.length && !person) candidates = sections.filter((slot) => /gallery|three-column|editorial|alternating/.test(slot.section.layout) && !/hero/.test(slot.section.layout) && (used.get(slot.section.id) || 0) < capacity(slot));
    if (candidates.length) { asset.sectionId = null; place(asset, candidates[0]); asset.hero = wanted === 'hero'; asset.generic = false; }
    else unplaced.push({ id: asset.id, section: wanted });
  }
  return { assets, unplaced };
}

const publicRecord = (record) => ({ ...record });

module.exports = { CORE_SECTIONS, missingSections, CATEGORIES, SECTION_OPTIONS, SECTION_IDS, NO_PEOPLE, categoryOf, verificationOf, recommend, normalizeDecision, autoSelection, buildRecords, storePicture, processRecord, loadOriginal, recordFromUpload, approvedAssets, refineForPlan, assetFromProcessed, mapToPlan, publicRecord, idOf };
