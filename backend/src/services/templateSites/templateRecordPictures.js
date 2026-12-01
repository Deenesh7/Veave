/**
 * Pictures made for the cards of a page (one per record of a data file the page imports) are put in place by code, not by the writing
 * model: the record's picture field is set to the new picture. A data file other pages also show is never changed: this page gets its
 * own copy of it (same exports and fields, the new pictures), and only this page's import points at the copy. The result is exact and
 * checked: every picture is on the page afterwards, or the call says which ones are not.
 */
const RECORD = /\{[^{}]*\}/g;
const NAME = /\b(?:title|name|label)\s*:\s*(["'`])([^"'`]+)\1/;
const IMAGE = /(\b(?:image|img|photo|picture|cover|thumbnail)\s*:\s*)(["'`])([^"'`]*)\2/;
const SOURCE = /\.(?:jsx?|tsx?)$/;

const path = require('node:path').posix;
const slug = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'page';
const withoutExt = (file) => file.replace(/\.(?:jsx?|tsx?)$/, '');
const IMPORT = /(from\s+)(["'])(\.{1,2}\/[^"']+)\2/g;

/** The import in `source` (a file at `fromPath`) that loads `dataPath`: { whole, spec, index } or null. */
function importOf(source, fromPath, dataPath) {
  for (const match of String(source || '').matchAll(IMPORT)) {
    if (withoutExt(path.normalize(path.join(path.dirname(fromPath), match[3]))) === withoutExt(dataPath)) return { whole: match[0], lead: match[1], quote: match[2], spec: match[3] };
  }
  return null;
}

/** Other source files (not this page) that import the data file: when there is one, the file is shared and is not changed. */
function sharedWith(files, dataPath, pagePath) {
  return files.filter((file) => file.path !== pagePath && file.path !== dataPath && SOURCE.test(file.path) && typeof file.content === 'string' && importOf(file.content, file.path, dataPath)).map((file) => file.path);
}

/** Sets the picture of each named record in a data file's source. Returns { content, set: [record names] }. */
function setPictures(content, pictures) {
  const set = [];
  const next = String(content).replace(RECORD, (record) => {
    const name = (NAME.exec(record) || [])[2];
    const picture = name && pictures.find((item) => item.record === name && !set.includes(name));
    if (!picture || !IMAGE.test(record)) return record;
    set.push(name);
    return record.replace(IMAGE, (whole, key, quote) => `${key}${quote}${picture.path}${quote}`);
  });
  return { content: next, set };
}

/**
 * @param {object[]} files     the site's files
 * @param {object}   page      { name, componentPath }
 * @param {object[]} pictures  attachments with { path, record, recordsPath }
 * @returns {{ files: object[], placed: string[], missing: object[] }} placed = the picture paths now on the page
 */
function placeRecordPictures(files, page, pictures) {
  let next = files;
  const placed = [];
  const missing = [];
  const pageFile = () => next.find((file) => file.path === page.componentPath);
  const groups = new Map();
  for (const picture of pictures.filter((item) => item.record && item.recordsPath)) groups.set(picture.recordsPath, [...(groups.get(picture.recordsPath) || []), picture]);
  for (const [dataPath, group] of groups) {
    const data = next.find((file) => file.path === dataPath);
    const source = String(pageFile()?.content || '');
    const imported = importOf(source, page.componentPath, dataPath);
    if (!data || !imported) { missing.push(...group); continue; }
    const shared = sharedWith(next, dataPath, page.componentPath).length > 0;
    const { content, set } = setPictures(data.content, group);
    if (!set.length) { missing.push(...group); continue; }
    if (shared) {
      // This page's own copy: the other pages keep showing the shared file exactly as it was.
      const copyPath = dataPath.replace(/(\.(?:jsx?|tsx?))$/, `-${slug(page.name)}$1`);
      const copy = { path: copyPath, content: `// This page's own copy of ${dataPath} (with its own pictures); the other pages use ${dataPath}.\n${content}`, language: data.language || 'javascript', encoding: 'utf8' };
      const relative = `${imported.spec.replace(/[^/]+$/, '')}${withoutExt(copyPath.split('/').pop())}`;
      next = next.filter((file) => file.path !== copyPath).concat(copy).map((file) => (file.path === page.componentPath ? { ...file, content: file.content.replace(imported.whole, `${imported.lead}${imported.quote}${relative}${imported.quote}`) } : file));
    } else {
      next = next.map((file) => (file.path === dataPath ? { ...file, content } : file));
    }
    for (const picture of group) (set.includes(picture.record) ? placed : missing).push(set.includes(picture.record) ? picture.path : picture);
  }
  return { files: next, placed, missing };
}

/**
 * Pictures made to REPLACE a picture the page shows ("change this image"): the old picture's path is swapped for the new one, by code,
 * in the page's own file or in a data file only this page imports. A picture whose path lives in a file other pages share is left to the
 * page writer. Returns { files, placed: [new paths], missing: [pictures] }.
 */
function placeReplacedPictures(files, page, pictures) {
  let next = files;
  const placed = [];
  const missing = [];
  const pageSource = String(next.find((file) => file.path === page.componentPath)?.content || '');
  const ownData = [...pageSource.matchAll(IMPORT)].map((match) => withoutExt(path.normalize(path.join(path.dirname(page.componentPath), match[3]))))
    .map((base) => next.find((file) => withoutExt(file.path) === base && /^src\/data\//.test(file.path)))
    .filter((file) => file && !sharedWith(next, file.path, page.componentPath).length).map((file) => file.path);
  const candidates = [page.componentPath, ...ownData];
  // Pictures the page computes per card ('/images/item-' + (index + 1) + '.svg'): the expression becomes a lookup in the new pictures
  // (card N gets its own), falling back to the old path for a card that has none.
  const computed = new Map();
  for (const picture of pictures.filter((item) => item.replacesKind === 'computed' && item.replacesExpression && item.replacesIndexVar)) {
    computed.set(picture.replacesExpression, [...(computed.get(picture.replacesExpression) || []), picture]);
  }
  for (const [expression, group] of computed) {
    const file = next.find((item) => item.path === page.componentPath);
    if (!file || !String(file.content).includes(expression)) { missing.push(...group); continue; }
    const list = [];
    for (const picture of group) list[Number(picture.replacesN) - Number(picture.replacesOffset || 0)] = picture.path;
    const lookup = `([${Array.from(list, (item) => (item ? JSON.stringify(item) : 'null')).join(', ')}][${group[0].replacesIndexVar}] || ${expression})`;
    next = next.map((item) => (item.path === page.componentPath ? { ...item, content: item.content.split(expression).join(lookup) } : item));
    placed.push(...group.map((picture) => picture.path));
  }
  // Pictures traced from the rendered page to the exact place their path is written: replaced right there (last place first in a file,
  // so the positions of the others stay right). A place whose text changed since is skipped and left to the page writer.
  const byFile = new Map();
  for (const picture of pictures.filter((item) => item.replacesKind === 'occurrence' && item.replacesFile && Number.isInteger(item.replacesStart))) byFile.set(picture.replacesFile, [...(byFile.get(picture.replacesFile) || []), picture]);
  for (const [filePath, group] of byFile) {
    const file = next.find((item) => item.path === filePath);
    if (!file || typeof file.content !== 'string') { missing.push(...group); continue; }
    let content = file.content;
    for (const picture of [...group].sort((a, b) => b.replacesStart - a.replacesStart)) {
      const slice = content.slice(picture.replacesStart, picture.replacesEnd);
      if (slice.slice(1, -1) !== picture.replaces) { missing.push(picture); continue; }
      content = `${content.slice(0, picture.replacesStart)}${slice[0]}${picture.path}${slice[0]}${content.slice(picture.replacesEnd)}`;
      placed.push(picture.path);
    }
    next = next.map((item) => (item.path === filePath ? { ...item, content } : item));
  }
  for (const picture of pictures.filter((item) => item.replaces && !['video', 'computed', 'occurrence'].includes(item.replacesKind))) {
    const quoted = new RegExp(`(["'\`])${picture.replaces.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1`, 'g');
    const where = candidates.find((candidate) => quoted.test(String(next.find((file) => file.path === candidate)?.content || '')));
    if (!where) { missing.push(picture); continue; }
    next = next.map((file) => (file.path === where ? { ...file, content: file.content.replace(quoted, (whole, quote) => `${quote}${picture.path}${quote}`) } : file));
    placed.push(picture.path);
  }
  return { files: next, placed, missing };
}

/**
 * Does the instruction ask for pictures and nothing else ("generate imge for this page of saveetha medical college")? Then placing the
 * pictures is the whole change and no page rewrite is needed.
 */
function picturesOnly(ownerWords) {
  const text = String(ownerWords || '').toLowerCase().replace(/\b(?:for|of|about)\s+(?:the\s+)?[a-z][\w .'-]{2,80}$/i, ' ');
  const FILLER = new Set(['generate', 'create', 'make', 'add', 'put', 'give', 'show', 'insert', 'use', 'set', 'replace', 'change', 'update', 'new', 'all', 'the', 'a', 'an', 'this', 'that', 'these', 'those', 'page', 'site', 'website', 'for', 'of', 'in', 'on', 'to', 'me', 'some', 'please', 'pls', 'plz', 'more', 'every', 'each', 'real', 'good', 'nice', 'relevant', 'suitable', 'proper', 'here', 'there', 'section', 'sections', 'cards', 'card', 'with', 'and', 'it', 'its', 'them', 'ai', 'generated', 'different', 'better', 'their', 'our', 'my']);
  const words = text.match(/[a-z]+/g) || [];
  const picture = /^(?:ima?ge?s?|imgs?|iamge?s?|imgaes?|imagery|photos?|phots?|phtos?|fotos?|photographs?|pictures?|pictur|picutres?|pics?|visuals?|thumbnails?)$/;
  return words.some((word) => picture.test(word)) && words.every((word) => picture.test(word) || FILLER.has(word));
}

module.exports = { placeReplacedPictures, placeRecordPictures, picturesOnly, setPictures, sharedWith, importOf };
