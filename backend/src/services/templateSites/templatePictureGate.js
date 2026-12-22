/**
 * The pictures of a researched page, checked like its facts.
 *
 * The section plan gives each section its verified pictures; live run 28 gave the writer more than 20 and the page used 2, and nothing
 * noticed. Here every draft is checked for: the planned pictures on the page (each by its remote address, or by the file the localiser
 * saved it as: public/assets/images/added-<first 10 of sha256>.<ext>), a picture shown twice, a picture without alt text; and after a
 * repair, a picture the page showed before and lost. Problems are the generator's issues, so they reach the repair loop.
 */
const validation = require('./templateValidationService');

const IMG_SRC = /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|\{\s*["'`]([^"'`]+)["'`]\s*\})/g;
const ALT = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*["'`]([^"'`]*)["'`]\s*\}|\{([^}]+)\})/;

const sourceOf = (files, page) => (files || []).filter((file) => file && file.encoding !== 'base64' && (!page?.componentPath || file.path === page.componentPath)).map((file) => String(file.content || '')).join('\n');

/** The pictures the plan gives each section: [{ section, layout, url, sha, kind }]. */
function plannedPictures(architecture) {
  return (architecture?.sections || []).flatMap((spec) => (spec.images || []).filter((image) => image?.url).map((image) => ({ section: spec.title, layout: spec.layout, url: image.url, sha: String(image.sha256 || '').slice(0, 10), kind: image.kind || image.role || '' })));
}

/** The site file a planned picture is shown as: the file its address was saved as (aliases), else the file named by its fingerprint. */
function fileOf(picture, source, aliases = null) {
  const alias = aliases?.get?.(picture.url);
  if (alias && source.includes(alias)) return alias;
  return picture.sha ? ((source.match(new RegExp(`/assets/images/added-${picture.sha}\\.[a-z0-9]+`)) || [])[0] || '') : '';
}

/** Is a planned picture on the page: its address, the file its address was saved as, or the file named by its fingerprint? */
function shown(picture, source, aliases = null) {
  return source.includes(picture.url) || Boolean(fileOf(picture, source, aliases));
}

/** The <img> elements of a source: [{ src, alt, hasAlt }]. */
function imagesOf(source) {
  const out = [];
  for (const match of String(source).matchAll(IMG_SRC)) {
    const tagEnd = source.indexOf('>', match.index);
    const tag = source.slice(match.index, tagEnd + 1);
    const alt = ALT.exec(tag);
    const text = alt ? (alt[1] ?? alt[2] ?? alt[3] ?? alt[4] ?? '') : null;
    out.push({ src: match[1] || match[2] || match[3], alt: text, hasAlt: alt !== null && String(text).trim() !== '' });
  }
  return out;
}

/**
 * The picture problems of a draft. `strict`: a full-page researched plan (pictures the plan gives are required as its facts are). A plan
 * whose pictures are mostly missing is critical (the page is not illustrated as planned); a few missing, a repeated picture or a missing
 * alt text are warnings the repair loop fixes when it can.
 */
function problems({ architecture, candidate, page, strict = false, aliases = null }) {
  const planned = plannedPictures(architecture);
  const source = sourceOf(candidate, page);
  if (!source) return [];
  const out = [];
  const where = { path: page?.componentPath, route: page?.route };
  if (planned.length) {
    const missing = planned.filter((picture) => !shown(picture, source, aliases));
    if (missing.length) {
      const share = missing.length / planned.length;
      const bySection = new Map();
      for (const picture of missing) bySection.set(picture.section, [...(bySection.get(picture.section) || []), picture]);
      const lines = [...bySection].map(([section, list]) => `"${section}" (${list[0].layout}): ${list.map((picture) => picture.url).join(', ')}`);
      out.push(Object.assign(validation.issue('semantic', `Planned pictures are not on the page (${missing.length} of ${planned.length}): ${lines.join(' | ')}`, { ...where, cause: 'The section plan gives these verified pictures to these sections; the page does not show them.', action: 'Show each listed picture in its section with an <img> (its exact address, meaningful alt text, fixed aspect ratio with object-cover, loading="lazy" below the first section). Keep every fact and every other picture.' }), { severity: strict && share > 0.5 ? 'critical' : 'warning', pictures: missing }));
    }
  }
  const images = imagesOf(source);
  const counts = new Map();
  for (const image of images) counts.set(image.src, (counts.get(image.src) || 0) + 1);
  const twice = [...counts].filter(([src, count]) => count > 1 && !/placeholder|\.svg$/i.test(src));
  if (twice.length) out.push(Object.assign(validation.issue('semantic', `A picture is shown more than once: ${twice.map(([src, count]) => `${src} (${count} times)`).join(', ')}.`, { ...where, action: 'Show each picture once; use another planned picture or the section\'s image-free layout instead.' }), { severity: 'warning' }));
  // No alt attribute at all (alt="" is the right markup for a decorative picture).
  const noAlt = images.filter((image) => image.alt === null);
  if (noAlt.length) out.push(Object.assign(validation.issue('semantic', `Pictures without alt text: ${noAlt.map((image) => image.src).slice(0, 6).join(', ')}.`, { ...where, action: 'Give each picture a short alt text saying what it shows (from its planned description), or alt="" with aria-hidden for a purely decorative one.' }), { severity: 'warning' }));
  return out;
}

/** Pictures a draft showed and the next one does not (a repair that dropped a picture): [src]. */
function lostPictures(beforeFiles, afterFiles, page) {
  const before = new Set(imagesOf(sourceOf(beforeFiles, page)).map((image) => image.src));
  const after = new Set(imagesOf(sourceOf(afterFiles, page)).map((image) => image.src));
  return [...before].filter((src) => !after.has(src));
}

/** Counts for the owner and the repair log: planned, on the page, missing. */
function summary({ architecture, candidate, page, aliases = null }) {
  const planned = plannedPictures(architecture);
  const source = sourceOf(candidate, page);
  const used = planned.filter((picture) => shown(picture, source, aliases));
  return { planned: planned.length, used: used.length, missing: planned.length - used.length, onPage: imagesOf(source).length, sections: [...new Set(used.map((picture) => picture.section))].length };
}

/**
 * What the owner is told about the pictures, and what is kept with each placed picture: counts (found by the research, given to the
 * writer, on the page, withheld or rejected and why) and, per picture on the page, its section, original address, source page, source
 * kind, licence evidence, how it was verified, when it was retrieved and the file it is stored as.
 */
function report({ architecture, candidate, page, aliases = null }) {
  if (!architecture?.sections?.length) return null;
  const source = sourceOf(candidate, page);
  const stats = architecture.pictures || {};
  const placed = [];
  for (const spec of architecture.sections) {
    for (const image of spec.images || []) {
      const picture = { url: image.url, sha: String(image.sha256 || '').slice(0, 10) };
      if (!shown(picture, source, aliases)) continue;
      const file = fileOf(picture, source, aliases);
      placed.push({ section: spec.title, url: image.url, file: file || (image.url.startsWith('/') ? image.url : ''), sourcePage: image.sourcePage || '', sourceHost: image.sourceHost || '', tier: image.tier || '', license: image.license || null, verification: image.verification || (stats.visionChecked ? 'vision' : 'research checks'), retrievedAt: image.retrievedAt || '', alt: image.alt || '' });
    }
  }
  const given = plannedPictures(architecture).length;
  const counts = { found: Math.max(stats.candidates || 0, given), given, placed: placed.length, withheld: stats.withheld || 0, rejected: stats.visionRejected || 0, sections: new Set(placed.map((item) => item.section)).size, visionChecked: Boolean(stats.visionChecked) };
  const reasons = {};
  for (const item of stats.rejected || []) { const key = String(item.reason || '').replace(/\s*\([^)]*\)/g, ''); reasons[key] = (reasons[key] || 0) + 1; }
  return { counts, reasons, placed };
}

/** The owner's notices for a picture report: one summary line, the permission note, and the credits. */
function notices(pictureReport) {
  if (!pictureReport) return [];
  const { counts, reasons, placed } = pictureReport;
  const out = [];
  const why = Object.entries(reasons).map(([reason, count]) => `${count} ${reason}`).join('; ');
  out.push(`Pictures: ${counts.found} found by the research, ${counts.given} verified and given to the page${counts.visionChecked ? ' (each confirmed by a vision check)' : ''}, ${counts.placed} placed in ${counts.sections} section(s); ${counts.withheld + counts.rejected} not used${why ? ` (${why})` : ''}.`);
  const permission = placed.filter((item) => !item.license || item.license.status !== 'declared');
  if (permission.length) out.push(`Check the rights to use ${permission.length === placed.length ? 'these pictures' : `${permission.length} of these pictures`}: they come from the organisation's own website, and publishing them needs its permission unless the website is the organisation's own.`);
  if (placed.length) out.push(`Picture sources: ${placed.map((item) => `"${item.section}": ${item.sourcePage || item.url}`).join('; ')}.`);
  return out;
}

/**
 * For a repair: the planned pictures this draft shows, each with the exact address it is shown with and its section, to keep as they are.
 * (A repair rewrites the page; without this it can drop pictures it was not asked to touch, and the next repair puts them back.)
 */
function keepBlock({ architecture, candidate, page, aliases = null }) {
  const source = sourceOf(candidate, page);
  const kept = plannedPictures(architecture).filter((picture) => shown(picture, source, aliases)).map((picture) => {
    const file = source.includes(picture.url) ? picture.url : fileOf(picture, source, aliases);
    return `- <img src="${file}"> in the "${picture.section}" section`;
  });
  if (!kept.length) return '';
  return `PICTURES ALREADY ON THE PAGE (planned pictures this page shows correctly: keep every one of them, with exactly this src, in its section, while fixing the problems; never remove, replace or move one, and never write a picture's description as visible text):\n${kept.join('\n')}`;
}

module.exports = { keepBlock, problems, plannedPictures, imagesOf, lostPictures, summary, shown, report, notices };
