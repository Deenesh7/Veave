/**
 * Word (.docx) and Excel (.xlsx) readers over the files' own XML (no office program needed). A Word document has no fixed pages, so its
 * pages follow its page breaks (or fixed-size blocks when it has none). Every sheet of a workbook is one page.
 */
const crypto = require('node:crypto');
const path = require('node:path');
const sharp = require('sharp');
const pptx = require('./pptxExtractor');
const { MAX_PAGES, MIN_IMAGE_SIDE, MAX_IMAGES, clean, oneLine, makeItem, findUrls, safeLink } = require('./common');
const { drawItems } = require('./previewDraw');

const { tagOf, childrenOf, attrsOf, direct, first, deep, textOf, parse, root, relsOf, chartOf } = pptx.xml;
const BLOCKS_PER_PAGE = 40;
const MAX_SHEET_ROWS = 5000;
const SHEET_CHUNK = 200;

async function pictureFrom(files, target) {
  const bytes = files.get(target);
  if (!bytes || /\.(emf|wmf)$/i.test(target)) return null;
  try {
    const meta = await sharp(bytes).metadata();
    if (!meta.width || !meta.height) return null;
    const pass = ['png', 'jpeg', 'gif', 'webp', 'heif'].includes(meta.format);
    return { buffer: pass ? bytes : await sharp(bytes).png().toBuffer(), mime: pass ? (meta.format === 'jpeg' ? 'image/jpeg' : meta.format === 'heif' ? 'image/avif' : `image/${meta.format}`) : 'image/png', width: meta.width, height: meta.height };
  } catch { return null; }
}

/** Stores a picture once per document and returns its record (and whether it is new). */
function makePictureRegistry(warnings) {
  const seen = new Map();
  let count = 0;
  return (picture, page, newImages) => {
    const hash = crypto.createHash('sha1').update(picture.buffer).digest('hex');
    let record = seen.get(hash);
    if (!record) {
      if (count >= MAX_IMAGES) { if (!warnings.some((w) => /pictures were read/.test(w))) warnings.push(`Only the first ${MAX_IMAGES} pictures were read.`); return null; }
      count += 1;
      record = { id: `img-${count}`, hash, pages: [], width: picture.width, height: picture.height, mime: picture.mime, bytes: picture.buffer.length };
      seen.set(hash, record);
      newImages.push({ ...record, buffer: picture.buffer, page });
    }
    record.pages.push(page);
    return record;
  };
}

const mathText = (node) => deep(node, 't').map(textOf).join('');

/* ------------------------------------------------------------------ DOCX ------------------------------------------------------------------ */

async function extractDocx(buffer, { signal, progress = () => {}, onPage, maxPages = MAX_PAGES } = {}) {
  progress('reading', 0, 1);
  const files = await pptx.readZip(buffer);
  if (!files.has('word/document.xml')) throw Object.assign(new Error('This file is not a Word document.'), { code: 'DOCUMENT_UNREADABLE' });
  const rels = relsOf(files, 'word/document.xml');
  const styleNames = new Map();
  if (files.has('word/styles.xml')) for (const style of deep({ x: root(parse(files.get('word/styles.xml')), 'styles').styles }, 'style')) styleNames.set(attrsOf(style).styleId, String(attrsOf(first(style, 'name')).val || '').toLowerCase());
  const core = files.has('docProps/core.xml') ? parse(files.get('docProps/core.xml')) : [];
  const prop = (name) => oneLine(deep({ x: core }, name).map(textOf).join(' '), 200);
  const metadata = { title: prop('title'), author: prop('creator'), subject: prop('subject'), created: prop('created'), modified: prop('modified') };
  const warnings = [];
  const register = makePictureRegistry(warnings);
  const body = first({ x: root(parse(files.get('word/document.xml')), 'document').document }, 'body') || { x: [] };

  // The document as a flat list of blocks in order; a block carries its own page break marker.
  const blocks = [];
  const readParagraph = (p) => {
    const props = first(p, 'pPr');
    const style = attrsOf(first(props || { x: [] }, 'pStyle')).val || '';
    const styleName = styleNames.get(style) || String(style).toLowerCase();
    const numPr = first(props || { x: [] }, 'numPr');
    let text = '';
    const links = [];
    const pictures = [];
    let pageBreak = false;
    let equation = '';
    const walkRun = (run, link) => {
      for (const child of childrenOf(run)) {
        const name = tagOf(child);
        if (name === 't') { const piece = textOf(child); text += piece; if (link) link.text += piece; } else if (name === 'tab') text += ' ';
        else if (name === 'br') { if (attrsOf(child).type === 'page') pageBreak = true; else text += '\n'; } else if (name === 'lastRenderedPageBreak') pageBreak = true;
        else if (name === 'drawing' || name === 'pict') {
          const blip = deep(child, 'blip')[0];
          const embed = blip && attrsOf(blip).embed;
          const target = embed && rels.get(embed)?.target;
          const docPr = deep(child, 'docPr')[0];
          if (target) pictures.push({ target, alt: oneLine(attrsOf(docPr).descr || attrsOf(docPr).title || '', 300) });
        }
      }
    };
    for (const child of childrenOf(p)) {
      const name = tagOf(child);
      if (name === 'r') walkRun(child, null);
      else if (name === 'hyperlink') {
        const url = safeLink(rels.get(attrsOf(child).id)?.url) || (attrsOf(child).anchor ? '' : '');
        const link = { url, text: '' };
        for (const run of direct(child, 'r')) walkRun(run, link);
        if (url) links.push({ url, text: oneLine(link.text, 200) });
      } else if (name === 'oMath' || name === 'oMathPara') equation += `${mathText(child)} `;
    }
    return { kind: 'paragraph', text: clean(text), style: styleName, links, pictures, pageBreak, equation: oneLine(equation, 600), list: numPr ? { level: Number(attrsOf(first(numPr, 'ilvl')).val) || 0 } : null };
  };
  const readTable = (tbl) => {
    const rows = direct(tbl, 'tr').map((tr) => direct(tr, 'tc').map((tc) => oneLine(direct(tc, 'p').map((p) => readParagraph(p).text).join(' '), 500)));
    const links = deep(tbl, 'hyperlink').map((h) => ({ url: safeLink(rels.get(attrsOf(h).id)?.url), text: oneLine(deep(h, 't').map(textOf).join(''), 200) })).filter((l) => l.url);
    return { kind: 'table', rows: rows.filter((row) => row.some(Boolean)), links };
  };
  for (const node of childrenOf(body)) {
    const name = tagOf(node);
    if (name === 'p') blocks.push(readParagraph(node));
    else if (name === 'tbl') blocks.push(readTable(node));
    else if (name === 'sdt') for (const inner of deep(node, 'p')) blocks.push(readParagraph(inner));
  }

  // Pages: at page breaks; otherwise fixed-size groups.
  const groups = [[]];
  let sinceBreak = 0;
  for (const block of blocks) {
    if ((block.pageBreak && groups[groups.length - 1].length) || sinceBreak >= BLOCKS_PER_PAGE) { groups.push([]); sinceBreak = 0; }
    groups[groups.length - 1].push(block);
    sinceBreak += 1;
  }
  const nonEmpty = groups.filter((group) => group.length);
  const total = Math.min(nonEmpty.length, maxPages);
  if (nonEmpty.length > maxPages) warnings.push(`Only the first ${maxPages} of ${nonEmpty.length} pages were read.`);

  const frames = [];
  for (const file of [...files.keys()].filter((name) => /^word\/(header|footer)\d*\.xml$/.test(name)).sort()) {
    const text = oneLine(deep({ x: parse(files.get(file)) }, 'p').map((p) => readParagraph(p).text).join(' '), 400);
    if (text) frames.push({ kind: file.includes('header') ? 'header' : 'footer', text });
  }

  for (let index = 0; index < total; index += 1) {
    if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' });
    const n = index + 1;
    progress('text', n, total);
    const items = [];
    const newImages = [];
    let seq = 0;
    let heading = null;
    let list = null;
    const add = (fields) => { seq += 1; const item = makeItem(n, seq, { ...fields, ...(heading && fields.type !== 'heading' ? { under: heading.id } : {}) }); items.push(item); return item; };
    const links = [];
    for (const block of nonEmpty[index]) {
      if (block.kind === 'table') {
        list = null;
        if (block.rows.length) add({ type: 'table', rows: block.rows, headerRow: true, text: block.rows.map((row) => row.join(' | ')).join('\n'), ...(block.links.length ? { links: block.links } : {}) });
        links.push(...block.links);
        continue;
      }
      for (const picture of block.pictures) {
        const loaded = await pictureFrom(files, picture.target);
        if (!loaded || Math.min(loaded.width, loaded.height) < MIN_IMAGE_SIDE) continue;
        const record = register(loaded, n, newImages);
        if (record) add({ type: 'image', imageId: record.id, width: loaded.width, height: loaded.height, ...(picture.alt ? { alt: picture.alt } : {}), ...(record.pages.length > 1 ? { repeatedOn: record.pages.length } : {}) });
      }
      if (block.equation && !block.text) { list = null; add({ type: 'equation', text: block.equation, flags: [] }); continue; }
      if (!block.text) continue;
      const level = /^(title)$/.test(block.style) ? 1 : (/heading\s*(\d)/.exec(block.style)?.[1] ? Math.min(4, Number(/heading\s*(\d)/.exec(block.style)[1])) : 0);
      if (level) { list = null; heading = add({ type: 'heading', level, text: oneLine(block.text), ...(block.links.length ? { links: block.links } : {}) }); } else if (block.list || /list/.test(block.style)) {
        if (!list) list = add({ type: 'list', listItems: [], levels: [], text: '' });
        list.listItems.push(oneLine(block.text, 600)); list.levels.push(block.list?.level || 0);
        list.text = list.listItems.map((value, i) => `${'  '.repeat(list.levels[i])}• ${value}`).join('\n');
        if (block.links.length) list.links = [...(list.links || []), ...block.links];
      } else { list = null; add({ type: /quote/.test(block.style) ? 'quote' : 'paragraph', text: block.text, ...(block.links.length ? { links: block.links } : {}) }); }
      if (block.equation) add({ type: 'equation', text: block.equation });
      links.push(...block.links);
    }
    const known = new Set(links.map((link) => link.url));
    for (const item of items) for (const found of findUrls(item.text)) if (!known.has(found.url) && safeLink(found.url)) { known.add(found.url); links.push({ ...found, source: 'text' }); }
    const seenLinks = new Set();
    for (const link of links) { if (seenLinks.has(link.url)) continue; seenLinks.add(link.url); add({ type: 'link', url: link.url, text: link.text || link.url, linkSource: link.source || 'hyperlink' }); }
    if (index === 0) for (const frame of frames) add({ type: 'metadata', kind: frame.kind, text: frame.text });
    progress('images', n, total);
    const title = items.find((item) => item.type === 'heading')?.text || oneLine(items.find((item) => item.text && item.type !== 'metadata')?.text || '', 80);
    const preview = await drawItems(items, { title: metadata.title }).catch(() => null);
    await onPage({ number: n, kind: 'page', title, width: 595, height: 842, preview, items, newImages, scanned: false, needsVision: false, vectorOps: 0, chars: items.reduce((sum, item) => sum + (item.text || '').length, 0), hasImages: items.some((item) => item.type === 'image') });
  }
  return { metadata: { ...metadata, pageCount: total }, pageCount: total, warnings };
}

/* ------------------------------------------------------------------ XLSX ------------------------------------------------------------------ */

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const columnIndex = (ref) => { let n = 0; for (const ch of /^[A-Z]+/i.exec(ref)?.[0] || '') n = n * 26 + (ch.toUpperCase().charCodeAt(0) - 64); return n - 1; };
const serialToDate = (serial) => { const ms = Math.round((Number(serial) - 25569) * 86400 * 1000); const date = new Date(ms); return Number.isFinite(date.getTime()) ? (ms % 86400000 === 0 ? date.toISOString().slice(0, 10) : date.toISOString().slice(0, 16).replace('T', ' ')) : String(serial); };

async function extractXlsx(buffer, { signal, progress = () => {}, onPage, maxPages = MAX_PAGES } = {}) {
  progress('reading', 0, 1);
  const files = await pptx.readZip(buffer);
  if (!files.has('xl/workbook.xml')) throw Object.assign(new Error('This file is not an Excel workbook.'), { code: 'DOCUMENT_UNREADABLE' });
  const warnings = [];
  const register = makePictureRegistry(warnings);
  const shared = files.has('xl/sharedStrings.xml') ? direct({ x: root(parse(files.get('xl/sharedStrings.xml')), 'sst').sst }, 'si').map((si) => deep(si, 't').map(textOf).join('')) : [];
  const dateStyles = new Set();
  if (files.has('xl/styles.xml')) {
    const styles = root(parse(files.get('xl/styles.xml')), 'styleSheet').styleSheet;
    const custom = new Map(deep({ x: styles }, 'numFmt').map((node) => [Number(attrsOf(node).numFmtId), String(attrsOf(node).formatCode || '')]));
    const xfs = direct(first({ x: styles }, 'cellXfs') || { x: [] }, 'xf');
    xfs.forEach((xf, i) => { const id = Number(attrsOf(xf).numFmtId); const code = custom.get(id); if (BUILTIN_DATE_FORMATS.has(id) || (code && /[dmyhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')))) dateStyles.add(i); });
  }
  const workbook = root(parse(files.get('xl/workbook.xml')), 'workbook').workbook;
  const wbRels = relsOf(files, 'xl/workbook.xml');
  const sheets = deep({ x: workbook }, 'sheet').map((sheet) => ({ name: attrsOf(sheet).name, state: attrsOf(sheet).state, target: wbRels.get(attrsOf(sheet).id)?.target })).filter((sheet) => sheet.target && files.has(sheet.target) && sheet.state !== 'hidden' && sheet.state !== 'veryHidden');
  if (!sheets.length) throw Object.assign(new Error('The workbook has no sheets.'), { code: 'DOCUMENT_EMPTY' });
  const core = files.has('docProps/core.xml') ? parse(files.get('docProps/core.xml')) : [];
  const prop = (name) => oneLine(deep({ x: core }, name).map(textOf).join(' '), 200);
  const metadata = { title: prop('title'), author: prop('creator'), created: prop('created'), modified: prop('modified') };
  const total = Math.min(sheets.length, maxPages);
  if (sheets.length > maxPages) warnings.push(`Only the first ${maxPages} of ${sheets.length} sheets were read.`);

  for (let index = 0; index < total; index += 1) {
    if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' });
    const n = index + 1;
    const sheet = sheets[index];
    progress('text', n, total);
    const xml = root(parse(files.get(sheet.target)), 'worksheet').worksheet;
    const sheetRels = relsOf(files, sheet.target);
    const grid = [];
    const formulas = [];
    let truncated = false;
    for (const row of deep({ x: xml }, 'row')) {
      const rowIndex = Number(attrsOf(row).r) - 1;
      if (rowIndex >= MAX_SHEET_ROWS) { truncated = true; break; }
      for (const cell of direct(row, 'c')) {
        const a = attrsOf(cell);
        const column = columnIndex(a.r || 'A');
        const v = textOf(first(cell, 'v') || { x: [] });
        let value = '';
        if (a.t === 's') value = shared[Number(v)] ?? '';
        else if (a.t === 'inlineStr') value = deep(cell, 't').map(textOf).join('');
        else if (a.t === 'b') value = v === '1' ? 'TRUE' : 'FALSE';
        else if (v !== '' && dateStyles.has(Number(a.s)) && !Number.isNaN(Number(v))) value = serialToDate(v);
        else value = v;
        const formula = textOf(first(cell, 'f') || { x: [] });
        if (formula) formulas.push({ cell: a.r, formula: oneLine(formula, 300) });
        (grid[rowIndex] ||= [])[column] = oneLine(value, 500);
      }
    }
    const merged = deep({ x: xml }, 'mergeCell').map((node) => attrsOf(node).ref).filter(Boolean);
    const valueAt = (ref) => { const m = /^([A-Z]+)(\d+)$/i.exec(String(ref || '')); return m ? (grid[Number(m[2]) - 1]?.[columnIndex(m[1])] || '') : ''; };
    const links = deep({ x: xml }, 'hyperlink').map((node) => ({ url: safeLink(sheetRels.get(attrsOf(node).id)?.url), text: valueAt(attrsOf(node).ref) || attrsOf(node).ref })).filter((l) => l.url);
    let rows = grid.filter(Boolean).map((row) => Array.from({ length: Math.max(...grid.filter(Boolean).map((r) => r.length)) }, (_, i) => row[i] ?? ''));
    rows = rows.filter((row) => row.some(Boolean));
    const width = Math.max(0, ...rows.map((row) => { let last = row.length; while (last > 0 && !row[last - 1]) last -= 1; return last; }));
    rows = rows.map((row) => row.slice(0, width));
    const items = [];
    const newImages = [];
    let seq = 0;
    const add = (fields) => { seq += 1; const item = makeItem(n, seq, fields); items.push(item); return item; };
    const heading = add({ type: 'heading', level: 1, text: oneLine(sheet.name, 120) });
    if (rows.length) {
      let previous = null;
      for (let from = 0; from < rows.length; from += SHEET_CHUNK) {
        const chunk = rows.slice(from, from + SHEET_CHUNK);
        const item = add({ type: 'table', rows: chunk, headerRow: from === 0, text: chunk.map((row) => row.join(' | ')).join('\n'), under: heading.id, sheet: sheet.name, ...(from === 0 && merged.length ? { mergedCells: merged.slice(0, 50) } : {}), ...(previous ? { continuesFrom: previous.id } : {}) });
        if (previous) previous.continuesOn = item.id;
        previous = item;
      }
    } else warnings.push(`The sheet "${sheet.name}" has no data.`);
    if (formulas.length) add({ type: 'note', text: `Formulas on this sheet: ${formulas.slice(0, 30).map((entry) => `${entry.cell} = ${entry.formula}`).join('; ')}${formulas.length > 30 ? '…' : ''}`, under: heading.id });
    if (truncated) warnings.push(`The sheet "${sheet.name}" is longer than ${MAX_SHEET_ROWS} rows; the rest was not read.`);
    // Charts and pictures placed on the sheet.
    const drawingTarget = [...sheetRels.values()].find((rel) => rel.type === 'drawing')?.target;
    if (drawingTarget && files.has(drawingTarget)) {
      const drawingRels = relsOf(files, drawingTarget);
      const drawing = root(parse(files.get(drawingTarget)), 'wsDr').wsDr;
      for (const chart of deep({ x: drawing }, 'chart')) {
        const target = drawingRels.get(attrsOf(chart).id)?.target;
        if (!target || !files.has(target)) continue;
        const data = chartOf(files.get(target));
        add({ type: 'chart', chartKind: data.kind, title: data.title, rows: data.rows, headerRow: true, under: heading.id, text: [data.title && `Chart: ${data.title}`, ...data.rows.map((row) => row.join(' | '))].filter(Boolean).join('\n') });
      }
      for (const blip of deep({ x: drawing }, 'blip')) {
        const target = drawingRels.get(attrsOf(blip).embed)?.target;
        const loaded = target && await pictureFrom(files, target);
        if (!loaded || Math.min(loaded.width, loaded.height) < MIN_IMAGE_SIDE) continue;
        const record = register(loaded, n, newImages);
        if (record) add({ type: 'image', imageId: record.id, width: loaded.width, height: loaded.height, under: heading.id });
      }
    }
    const seenLinks = new Set();
    for (const link of links) { if (seenLinks.has(link.url)) continue; seenLinks.add(link.url); add({ type: 'link', url: link.url, text: link.text || link.url, linkSource: 'hyperlink' }); }
    progress('images', n, total);
    const preview = await drawItems(items, { title: `Sheet: ${sheet.name}` }).catch(() => null);
    await onPage({ number: n, kind: 'sheet', title: sheet.name, width: 900, height: 1200, preview, items, newImages, scanned: false, needsVision: false, vectorOps: 0, chars: rows.reduce((sum, row) => sum + row.join('').length, 0), hasImages: newImages.length > 0 });
  }
  return { metadata: { ...metadata, pageCount: total }, pageCount: total, warnings };
}

module.exports = { extractDocx, extractXlsx, makePictureRegistry, pictureFrom };
