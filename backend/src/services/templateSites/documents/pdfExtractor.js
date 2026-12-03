/**
 * Reads a PDF: the text layer (with its layout), the pictures, the page itself as a picture, and a first structure (headings, paragraphs,
 * lists, tables, captions, statistics). Everything is decided from the file's own geometry (font sizes, positions, repetition across pages),
 * so it works for any document. Pages with no usable text layer are marked for the vision reader (see understanding.js).
 */
const crypto = require('node:crypto');
const path = require('node:path');
const sharp = require('sharp');
const { MAX_PAGES, MIN_IMAGE_SIDE, MAX_IMAGES, clean, oneLine, makeItem, detectStat, plausibleStat, findUrls, safeLink } = require('./common');

const PREVIEW_WIDTH = 1300;
const BULLET = /^([•◦▪●○■□▫·‣⁃*]|[-–—](?=\s)|\(?\d{1,3}[.)]|\(?[a-zA-Z][.)])\s+/;
const CAPTION = /^(fig(?:ure)?|table|chart|photo|image|plate|source)\.?\s*[\dIVXivx]*\s*[.:–-]/i;

const dirFor = (folder) => {
  try { return `${path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), folder)}/`; } catch { return `${path.join(__dirname, '../../../../node_modules/pdfjs-dist', folder)}/`; }
};

const multiply = (m1, m2) => [
  m1[0] * m2[0] + m1[2] * m2[1], m1[1] * m2[0] + m1[3] * m2[1],
  m1[0] * m2[2] + m1[2] * m2[3], m1[1] * m2[2] + m1[3] * m2[3],
  m1[0] * m2[4] + m1[2] * m2[5] + m1[4], m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
];

/** The text items of a page, grouped into lines (and each line into cells where there is a wide gap, which is how columns of a table appear). */
function buildLines(runs, fontInfo = () => ({})) {
  const sorted = runs.slice().sort((a, b) => (b.y - a.y) || (a.x - b.x));
  const rows = [];
  for (const run of sorted) {
    const row = rows.find((candidate) => Math.abs(candidate.y - run.y) <= Math.max(2, 0.45 * Math.min(candidate.size, run.size)));
    if (row) row.runs.push(run); else rows.push({ y: run.y, size: run.size, runs: [run] });
  }
  return rows.sort((a, b) => b.y - a.y).map((row) => {
    const runsInRow = row.runs.sort((a, b) => a.x - b.x);
    const cells = [];
    let boldChars = 0;
    let chars = 0;
    for (const run of runsInRow) {
      const info = fontInfo(run.font);
      const length = run.str.replace(/\s/g, '').length;
      chars += length;
      if (info.bold) boldChars += length;
      const last = cells[cells.length - 1];
      const gap = last ? run.x - last.x1 : 0;
      if (!last || gap > Math.max(0.75 * run.size, 6)) {
        cells.push({ x0: run.x, x1: run.x + run.w, text: run.str, size: run.size });
      } else {
        const needsSpace = gap > 0.15 * run.size && !/\s$/.test(last.text) && !/^\s/.test(run.str);
        last.text += (needsSpace ? ' ' : '') + run.str;
        last.x1 = Math.max(last.x1, run.x + run.w);
      }
    }
    const size = runsInRow.reduce((best, run) => (run.str.length > best.len ? { len: run.str.length, size: run.size } : best), { len: 0, size: row.size }).size;
    const text = cells.map((cell) => cell.text.trim()).filter(Boolean).join(' ');
    return { y: row.y, x0: cells[0].x0, x1: cells[cells.length - 1].x1, size, text, cells: cells.map((cell) => ({ ...cell, text: cell.text.trim() })).filter((cell) => cell.text), bold: chars > 0 && boldChars / chars > 0.6, chars };
  }).filter((line) => line.text);
}

/** A line that sits inside a block of table-like lines is a table row, however often its words repeat across pages. */
function inTableBlock(lines, index) {
  const line = lines[index];
  if (!line || line.cells.length < 2) return false;
  const near = (other) => other && other.cells.length >= 2 && Math.abs(other.y - line.y) <= 3.2 * line.size;
  return near(lines[index - 1]) || near(lines[index + 1]);
}

const maskDigits = (text) => oneLine(text, 200).toLowerCase().replace(/\d+/g, '#');

/** Puts the lines of a page in reading order: a page set in two columns is read column by column. */
function readingOrder(lines, width) {
  const narrow = lines.filter((line) => line.x1 - line.x0 < 0.55 * width);
  if (narrow.length < 8) return lines;
  const bins = new Map();
  for (const line of narrow) { const bin = Math.round(line.x0 / (0.05 * width)); bins.set(bin, (bins.get(bin) || 0) + 1); }
  const ranked = [...bins.entries()].sort((a, b) => b[1] - a[1]);
  const [first, second] = ranked;
  if (!second || first[1] < narrow.length * 0.25 || second[1] < narrow.length * 0.25) return lines;
  const left = Math.min(first[0], second[0]);
  const right = Math.max(first[0], second[0]);
  if ((right - left) * 0.05 * width < 0.25 * width) return lines;
  const boundary = ((left + right) / 2) * 0.05 * width;
  const spanning = (line) => line.x1 - line.x0 >= 0.6 * width;
  const out = [];
  let zone = { left: [], right: [] };
  const flush = () => { out.push(...zone.left, ...zone.right); zone = { left: [], right: [] }; };
  for (const line of lines) {
    if (spanning(line)) { flush(); out.push(line); } else (line.x0 < boundary ? zone.left : zone.right).push(line);
  }
  flush();
  return out;
}

/**
 * A page set in newspaper columns reads as lines with two long pieces side by side. When the pieces are running text (long, in two
 * separate bands) and not short table cells, every line is cut into its column pieces so each column reads on its own.
 */
function explodeColumns(lines, width) {
  const cells = lines.flatMap((line) => (line.cells.length >= 2 ? line.cells : []));
  if (cells.length < 8) return lines;
  const narrow = cells.filter((cell) => cell.x1 - cell.x0 < 0.55 * width);
  const average = narrow.reduce((sum, cell) => sum + cell.text.length, 0) / Math.max(1, narrow.length);
  if (average < 30) return lines; // short cells are a table
  const bins = new Map();
  for (const cell of narrow) { const bin = Math.round(cell.x0 / (0.05 * width)); bins.set(bin, (bins.get(bin) || 0) + 1); }
  const [first, second] = [...bins.entries()].sort((a, b) => b[1] - a[1]);
  if (!second || first[1] < narrow.length * 0.3 || second[1] < narrow.length * 0.3) return lines;
  const left = Math.min(first[0], second[0]); const right = Math.max(first[0], second[0]);
  if ((right - left) * 0.05 * width < 0.25 * width) return lines;
  const boundary = ((left + right) / 2) * 0.05 * width;
  const out = [];
  for (const line of lines) {
    if (line.cells.length < 2 || line.cells.some((cell) => cell.x1 - cell.x0 >= 0.6 * width)) { out.push(line); continue; }
    for (const side of [line.cells.filter((cell) => cell.x0 < boundary), line.cells.filter((cell) => cell.x0 >= boundary)]) {
      if (!side.length) continue;
      const text = side.map((cell) => cell.text).join(' ');
      out.push({ ...line, x0: side[0].x0, x1: side[side.length - 1].x1, text, cells: [{ x0: side[0].x0, x1: side[side.length - 1].x1, text, size: line.size }], chars: text.replace(/\s/g, '').length });
    }
  }
  return out;
}

/** Rows of consecutive lines whose cells line up in columns. Returns [{ from, to, rows }]. */
function findTables(lines) {
  const tables = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].cells.length < 2) { i += 1; continue; }
    const anchors = lines[i].cells.map((cell) => cell.x0);
    const tolerance = Math.max(6, 0.9 * lines[i].size);
    const nearest = (cell) => anchors.reduce((best, x, at) => (Math.abs(x - cell.x0) < best.distance ? { at, distance: Math.abs(x - cell.x0) } : best), { at: -1, distance: Infinity });
    let j = i + 1;
    while (j < lines.length && lines[j].cells.length >= 2 && lines[j].cells.every((cell) => nearest(cell).distance <= tolerance)
      && new Set(lines[j].cells.map((cell) => nearest(cell).at)).size === lines[j].cells.length
      && Math.abs(lines[j - 1].y - lines[j].y) <= 3.2 * lines[i].size) j += 1;
    if (j - i >= 2) {
      let start = i;
      // A header row is often centred or right-aligned over left-aligned columns: it joins the table when each of its cells sits over its own column.
      const above = lines[i - 1];
      const taken = tables.length && tables[tables.length - 1].to > i - 1;
      if (above && !taken && above.cells.length === anchors.length && Math.abs(above.y - lines[i].y) <= 3.2 * lines[i].size
        && above.cells.every((cell, k) => cell.x0 >= anchors[k] - tolerance && cell.x0 < (anchors[k + 1] ?? Infinity))) start = i - 1;
      const members = lines.slice(start, j);
      const rows = members.map((line) => { const row = anchors.map(() => ''); line.cells.forEach((cell) => { row[start < i && line === above ? above.cells.indexOf(cell) : nearest(cell).at] = cell.text; }); return row; });
      tables.push({ from: start, to: j, rows, lines: members });
      i = j;
    } else i += 1;
  }
  return tables;
}

const rankSizes = (sizes) => {
  const unique = [...new Set(sizes.map((size) => Math.round(size * 2) / 2))].sort((a, b) => b - a);
  return (size) => { const at = unique.indexOf(Math.round(size * 2) / 2); return at < 0 ? unique.length + 1 : Math.min(at + 1, 4); };
};

/** Lines -> blocks (heading, paragraph, list, table), each with its place on the page. */
function structure(lines, { body, headingLevel, width, height, top }) {
  const ordered = readingOrder(explodeColumns(lines, width), width);
  const tables = findTables(ordered);
  const inTable = new Map();
  tables.forEach((table, index) => { for (let k = table.from; k < table.to; k += 1) inTable.set(k, index); });
  const blocks = [];
  let current = null;
  let previous = null;
  let emittedTable = new Set();
  const place = (parts) => {
    const x0 = Math.min(...parts.map((l) => l.x0)); const x1 = Math.max(...parts.map((l) => l.x1));
    const yTop = Math.max(...parts.map((l) => l.y + l.size * 0.9)); const yBottom = Math.min(...parts.map((l) => l.y - l.size * 0.25));
    return { bbox: [Math.max(0, x0 / width), Math.max(0, (top - yTop) / height), Math.min(1, x1 / width), Math.min(1, (top - yBottom) / height)] };
  };
  const close = () => { if (current) { current.bbox = place(current.lines).bbox; blocks.push(current); } current = null; };
  ordered.forEach((line, index) => {
    if (inTable.has(index)) {
      const tableIndex = inTable.get(index);
      if (emittedTable.has(tableIndex)) return;
      emittedTable.add(tableIndex);
      close();
      const table = tables[tableIndex];
      blocks.push({ type: 'table', rows: table.rows.map((row) => row.map((cell) => oneLine(cell, 400))), lines: table.lines, bbox: place(table.lines).bbox, headerRow: table.lines[0].bold || (!table.rows[0].some((cell) => /\d/.test(cell)) && table.rows.slice(1).some((row) => row.some((cell) => /\d/.test(cell)))) });
      previous = null;
      return;
    }
    const gap = previous ? previous.y - line.y : Infinity;
    const heading = line.size >= body * 1.2
      || (line.bold && line.size >= body * 0.95 && line.text.length <= 90 && !/[.,;:]$/.test(line.text) && line.text.split(' ').length <= 14 && (gap > 1.15 * line.size || !previous));
    const bullet = BULLET.exec(line.text);
    if (heading) {
      if (current && current.type === 'heading' && Math.abs(current.size - line.size) < 0.6 && gap < 1.7 * line.size) { current.lines.push(line); current.text += ` ${line.text}`; } else { close(); current = { type: 'heading', level: headingLevel(line.size), size: line.size, text: line.text, lines: [line] }; }
    } else if (bullet) {
      if (!(current && current.type === 'list')) { close(); current = { type: 'list', size: line.size, listItems: [], lines: [] }; }
      current.listItems.push(line.text.replace(BULLET, '').trim());
      current.lines.push(line);
    } else if (current && current.type === 'list' && gap < 1.6 * line.size && line.x0 > current.lines[current.lines.length - 1].x0 - 1) {
      current.listItems[current.listItems.length - 1] += ` ${line.text}`;
      current.lines.push(line);
    } else if (current && current.type === 'paragraph' && gap < 1.7 * line.size && Math.abs(current.size - line.size) <= current.size * 0.12) {
      const joined = /[a-z]-$/.test(current.text) && /^[a-z]/.test(line.text) ? current.text.slice(0, -1) : `${current.text} `;
      current.text = joined + line.text;
      current.lines.push(line);
    } else {
      close();
      current = { type: 'paragraph', size: line.size, text: line.text, lines: [line] };
    }
    previous = line;
  });
  close();
  return blocks;
}

async function loadPdfjs() {
  return import('pdfjs-dist/legacy/build/pdf.mjs');
}

/** Decodes the picture objects of one page. Returns [{ bbox, width, height, channels, data, hash }]. */
async function pagePictures(pdfjs, page, view, signal) {
  const O = pdfjs.OPS;
  const list = await page.getOperatorList();
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const found = [];
  let vectorOps = 0;
  for (let i = 0; i < list.fnArray.length; i += 1) {
    const fn = list.fnArray[i];
    const args = list.argsArray[i];
    if (fn === O.save) stack.push(ctm.slice());
    else if (fn === O.restore) ctm = stack.pop() || ctm;
    else if (fn === O.transform) ctm = multiply(ctm, args);
    else if (fn === O.paintFormXObjectBegin) { stack.push(ctm.slice()); if (Array.isArray(args?.[0])) ctm = multiply(ctm, args[0]); }
    else if (fn === O.paintFormXObjectEnd) ctm = stack.pop() || ctm;
    else if (fn === O.constructPath) vectorOps += 1;
    else if (fn === O.paintImageXObject || fn === O.paintInlineImageXObject) {
      const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]]);
      const xs = corners.map((c) => c[0]); const ys = corners.map((c) => c[1]);
      const width = view[2] - view[0]; const height = view[3] - view[1];
      found.push({ name: fn === O.paintImageXObject ? args[0] : null, inline: fn === O.paintInlineImageXObject ? args[0] : null, bbox: [Math.max(0, (Math.min(...xs) - view[0]) / width), Math.max(0, (view[3] - Math.max(...ys)) / height), Math.min(1, (Math.max(...xs) - view[0]) / width), Math.min(1, (view[3] - Math.min(...ys)) / height)] });
    }
  }
  const pictures = [];
  for (const entry of found) {
    if (signal?.aborted) break;
    let object = entry.inline;
    if (!object && entry.name) {
      object = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 8000);
        const store = entry.name.startsWith('g_') ? page.commonObjs : page.objs;
        try { store.get(entry.name, (value) => { clearTimeout(timer); resolve(value); }); } catch { clearTimeout(timer); resolve(null); }
      });
    }
    if (!object || !object.data || !object.width || !object.height) continue;
    const { width, height, kind } = object;
    if (Math.min(width, height) < MIN_IMAGE_SIDE || width * height < 3600 || Math.max(width / height, height / width) > 14 || width * height > 60e6) continue;
    let channels = kind === 3 ? 4 : kind === 2 ? 3 : 1;
    let data = Buffer.from(object.data.buffer, object.data.byteOffset, object.data.length);
    if (kind === 1) {
      const row = Math.ceil(width / 8);
      const expanded = Buffer.alloc(width * height);
      for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) expanded[y * width + x] = (data[y * row + (x >> 3)] >> (7 - (x & 7))) & 1 ? 255 : 0;
      data = expanded; channels = 1;
    } else if (data.length < width * height * channels) continue;
    pictures.push({ bbox: entry.bbox, width, height, channels, data, hash: crypto.createHash('sha1').update(data).digest('hex') });
  }
  return { pictures, vectorOps };
}

async function encodePicture({ data, width, height, channels }) {
  let transparent = false;
  if (channels === 4) for (let i = 3; i < data.length; i += 4) if (data[i] < 250) { transparent = true; break; }
  const image = sharp(data, { raw: { width, height, channels } });
  if (!transparent && width * height > 1.2e6) return { buffer: await image.removeAlpha().jpeg({ quality: 92 }).toBuffer(), mime: 'image/jpeg' };
  return { buffer: await (transparent ? image : channels === 4 ? image.removeAlpha() : image).png().toBuffer(), mime: 'image/png' };
}

/**
 * Reads the whole PDF. `onPage(result)` receives every page as soon as it is read (with its buffers), so memory stays small.
 * `progress(stage, done, total)` reports: 'reading', 'text', 'images', 'tables'.
 */
async function extractPdf(buffer, { signal, progress = () => {}, onPage, maxPages = MAX_PAGES } = {}) {
  const pdfjs = await loadPdfjs();
  let canvasModule = null;
  try { canvasModule = require('@napi-rs/canvas'); } catch { canvasModule = null; }
  const task = pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, useSystemFonts: true, verbosity: 0, standardFontDataUrl: dirFor('standard_fonts'), cMapUrl: dirFor('cmaps'), cMapPacked: true });
  let pdf;
  try { pdf = await task.promise; } catch (error) {
    if (error?.name === 'PasswordException') throw Object.assign(new Error('The PDF is password protected. Remove the password and upload it again.'), { code: 'DOCUMENT_ENCRYPTED' });
    throw Object.assign(new Error('The PDF could not be read. It may be damaged.'), { code: 'DOCUMENT_UNREADABLE' });
  }
  const warnings = [];
  const total = Math.min(pdf.numPages, maxPages);
  if (pdf.numPages > maxPages) warnings.push(`Only the first ${maxPages} of ${pdf.numPages} pages were read.`);
  progress('reading', 0, total);
  const info = await pdf.getMetadata().then((meta) => meta?.info || {}).catch(() => ({}));
  const metadata = { title: oneLine(info.Title, 200), author: oneLine(info.Author, 200), subject: oneLine(info.Subject, 300), creator: oneLine(info.Creator, 120), created: oneLine(info.CreationDate, 40), pageCount: pdf.numPages };

  // Pass 1: the text of every page, to learn the document's body size, heading sizes and the lines that repeat on every page.
  const raw = [];
  const sizeChars = new Map();
  for (let n = 1; n <= total; n += 1) {
    if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' });
    const page = await pdf.getPage(n);
    const view = page.view;
    const content = await page.getTextContent();
    const runs = content.items.filter((item) => item.str && item.str.trim()).map((item) => ({ str: item.str, x: item.transform[4], y: item.transform[5], w: item.width || 0, size: Math.hypot(item.transform[2], item.transform[3]) || item.height || 10, font: item.fontName }));
    for (const run of runs) { const key = Math.round(run.size * 2) / 2; sizeChars.set(key, (sizeChars.get(key) || 0) + run.str.replace(/\s/g, '').length); }
    raw.push({ n, view, runs });
    page.cleanup();
    progress('text', n, total);
  }
  const body = [...sizeChars.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 10;
  const headingSizes = [...sizeChars.keys()].filter((size) => size >= body * 1.2);
  const headingLevel = rankSizes(headingSizes.length ? headingSizes : [body * 2]);
  const frames = new Map();
  for (const { n, view, runs } of raw) {
    const height = view[3] - view[1];
    const built = buildLines(runs);
    for (const [at, line] of built.entries()) {
      const edge = (view[3] - line.y) / height < 0.09 || (view[3] - line.y) / height > 0.91;
      if (!edge || inTableBlock(built, at)) continue;
      const key = maskDigits(line.text);
      if (!key) continue;
      if (!frames.has(key)) frames.set(key, new Set());
      frames.get(key).add(n);
    }
  }
  const repeatAfter = Math.max(3, Math.ceil(total * 0.3));
  const repeated = new Map([...frames.entries()].filter(([, pages]) => total >= 3 && pages.size >= repeatAfter).map(([key, pages]) => [key, pages.size]));

  const seenPictures = new Map();
  let imageCount = 0;
  let canvasWarned = false;
  const reportedFrames = new Set();

  for (let index = 0; index < raw.length; index += 1) {
    if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' });
    const { n, view, runs } = raw[index];
    const page = await pdf.getPage(n);
    const width = view[2] - view[0];
    const height = view[3] - view[1];
    const { pictures, vectorOps } = await pagePictures(pdfjs, page, view, signal).catch(() => ({ pictures: [], vectorOps: 0 }));
    progress('images', n, total);
    const fonts = new Map();
    const fontInfo = (name) => {
      if (!fonts.has(name)) {
        let info = {};
        try { const font = page.commonObjs.has(name) ? page.commonObjs.get(name) : null; info = { bold: Boolean(font?.bold) || /bold|black|heavy|semibold|demi/i.test(String(font?.name || '')) }; } catch { info = {}; }
        fonts.set(name, info);
      }
      return fonts.get(name);
    };
    const allLines = buildLines(runs, fontInfo);
    const frameLines = [];
    const lines = allLines.filter((line) => {
      const edge = (view[3] - line.y) / height < 0.09 || (view[3] - line.y) / height > 0.91;
      if (edge && !inTableBlock(allLines, allLines.indexOf(line)) && repeated.has(maskDigits(line.text))) { frameLines.push(line); return false; }
      return true;
    });
    const chars = lines.reduce((sum, line) => sum + line.chars, 0);
    const blocks = structure(lines, { body, headingLevel, width, height, top: view[3] });
    progress('tables', n, total);

    // The page as a picture: the original preview, and what the vision reader looks at.
    let preview = null;
    if (canvasModule) {
      try {
        const scale = Math.min(3, Math.max(0.6, PREVIEW_WIDTH / width));
        const viewport = page.getViewport({ scale });
        const canvas = canvasModule.createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        const context = canvas.getContext('2d');
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: context, canvas, viewport }).promise;
        preview = { buffer: await sharp(canvas.toBuffer('image/png')).jpeg({ quality: 78 }).toBuffer(), mime: 'image/jpeg', width: canvas.width, height: canvas.height };
      } catch (error) { if (!canvasWarned) { warnings.push(`Page previews could not be drawn (${String(error.message).slice(0, 120)}).`); canvasWarned = true; } }
    } else if (!canvasWarned) { warnings.push('Page previews are unavailable on this server.'); canvasWarned = true; }

    // Pictures: stored once per document; a picture repeated on many pages (a logo) is one stored file used by several items.
    const imageItems = [];
    const newImages = [];
    for (const picture of pictures) {
      let record = seenPictures.get(picture.hash);
      if (!record) {
        if (imageCount >= MAX_IMAGES) { if (!warnings.some((w) => /pictures were read/.test(w))) warnings.push(`Only the first ${MAX_IMAGES} pictures were read.`); continue; }
        const encoded = await encodePicture(picture).catch(() => null);
        if (!encoded) continue;
        imageCount += 1;
        record = { id: `img-${imageCount}`, hash: picture.hash, pages: [], width: picture.width, height: picture.height, mime: encoded.mime, bytes: encoded.buffer.length };
        seenPictures.set(picture.hash, record);
        newImages.push({ ...record, buffer: encoded.buffer, page: n });
      }
      record.pages.push(n);
      imageItems.push({ type: 'image', imageId: record.id, bbox: picture.bbox, width: picture.width, height: picture.height, repeated: record.pages.length > 1 ? record.pages.length : 0, top: picture.bbox[1] });
    }

    // One list in reading order: text blocks and pictures by their place on the page.
    const sequence = blocks.map((block) => ({ ...block, top: block.bbox[1] }));
    for (const image of imageItems.sort((a, b) => a.top - b.top)) {
      const at = sequence.findIndex((block) => block.top > image.top + 0.005);
      sequence.splice(at < 0 ? sequence.length : at, 0, image);
    }
    let seq = 0;
    const items = [];
    let heading = null;
    for (const block of sequence) {
      seq += 1;
      if (block.type === 'heading') {
        const item = makeItem(n, seq, { type: 'heading', level: block.level, text: oneLine(block.text), bbox: block.bbox });
        heading = item; items.push(item);
      } else if (block.type === 'paragraph') {
        const text = clean(block.text);
        const stat = plausibleStat(detectStat(text));
        const caption = CAPTION.test(text) || (block.size < body * 0.95 && text.length < 220 && imageItems.some((image) => block.bbox[1] >= image.bbox[3] - 0.01 && block.bbox[1] - image.bbox[3] < 0.07 && Math.min(block.bbox[2], image.bbox[2]) - Math.max(block.bbox[0], image.bbox[0]) > 0.1));
        items.push(makeItem(n, seq, stat ? { type: 'stat', text, value: stat.value, label: stat.label, bbox: block.bbox, under: heading?.id } : { type: caption ? 'caption' : 'paragraph', text, bbox: block.bbox, under: heading?.id }));
      } else if (block.type === 'list') {
        items.push(makeItem(n, seq, { type: 'list', listItems: block.listItems.map((value) => oneLine(value, 600)), text: block.listItems.map((value) => `• ${oneLine(value, 600)}`).join('\n'), bbox: block.bbox, under: heading?.id }));
      } else if (block.type === 'table') {
        items.push(makeItem(n, seq, { type: 'table', rows: block.rows, headerRow: Boolean(block.headerRow), text: block.rows.map((row) => row.join(' | ')).join('\n'), bbox: block.bbox, under: heading?.id }));
      } else if (block.type === 'image') {
        items.push(makeItem(n, seq, { type: 'image', imageId: block.imageId, width: block.width, height: block.height, bbox: block.bbox, under: heading?.id, ...(block.repeated ? { repeatedOn: block.repeated } : {}) }));
      }
    }
    // Hyperlinks: the page's own link annotations (with the words they cover), then addresses that are only written out in the text.
    const annotations = await page.getAnnotations().catch(() => []);
    const links = [];
    for (const annotation of annotations) {
      const url = safeLink(annotation.url || annotation.unsafeUrl);
      if (annotation.subtype !== 'Link' || !url || !Array.isArray(annotation.rect)) continue;
      const [rx0, ry0, rx1, ry1] = annotation.rect;
      // A run is a whole line; the part under the link is cut out by position (the words are laid out evenly along it).
      const covered = runs.filter((run) => run.y >= ry0 - 3 && run.y <= ry1 + 3 && run.x < rx1 && run.x + run.w > rx0).sort((a, b) => (b.y - a.y) || (a.x - b.x)).map((run) => {
        if (!run.w) return run.str;
        const from = Math.max(0, Math.round(((rx0 - run.x) / run.w) * run.str.length));
        const to = Math.min(run.str.length, Math.round(((rx1 - run.x) / run.w) * run.str.length));
        return run.str.slice(from, to);
      }).join(' ');
      links.push({ url, text: oneLine(covered, 300), source: 'annotation', bbox: [Math.max(0, (rx0 - view[0]) / width), Math.max(0, (view[3] - ry1) / height), Math.min(1, (rx1 - view[0]) / width), Math.min(1, (view[3] - ry0) / height)] });
    }
    const overlaps = (a, b) => a && b && a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
    for (const item of items) {
      if (!item.bbox || item.type === 'image' || item.type === 'metadata') continue;
      const mine = links.filter((link) => overlaps(item.bbox, link.bbox));
      if (mine.length) item.links = mine.map(({ url, text }) => ({ url, text }));
    }
    const known = new Set(links.map((link) => link.url));
    for (const item of items) for (const found of findUrls(item.text)) if (!known.has(found.url) && safeLink(found.url)) { known.add(found.url); links.push({ ...found, source: 'text', bbox: item.bbox }); }
    for (const link of links) { seq += 1; items.push(makeItem(n, seq, { type: 'link', url: link.url, text: link.text || link.url, bbox: link.bbox, linkSource: link.source })); }

    // Each picture knows the caption that sits right under it.
    for (const item of items.filter((entry) => entry.type === 'image')) {
      const caption = items.find((entry) => entry.type === 'caption' && !entry.forImage && entry.bbox[1] >= item.bbox[3] - 0.01 && entry.bbox[1] - item.bbox[3] < 0.08);
      if (caption) { item.captionId = caption.id; item.caption = caption.text; caption.forImage = item.id; }
    }
    for (const line of frameLines) {
      const key = maskDigits(line.text);
      if (reportedFrames.has(key)) continue;
      reportedFrames.add(key);
      seq += 1;
      items.push(makeItem(n, seq, { type: 'metadata', kind: (view[3] - line.y) / height < 0.5 ? 'header' : 'footer', text: oneLine(line.text), repeatedOn: repeated.get(key), bbox: [0, 0, 1, 0] }));
    }

    const scanned = chars < 25;
    const title = items.find((item) => item.type === 'heading')?.text || oneLine(items.find((item) => item.text && item.type !== 'metadata')?.text || '', 80);
    await onPage({
      number: n, kind: 'page', title, width: Math.round(width), height: Math.round(height), preview, items, newImages,
      scanned, needsVision: scanned || vectorOps > 40, vectorOps, chars, hasImages: imageItems.length > 0
    });
    page.cleanup();
  }
  return { metadata, pageCount: total, warnings };
}

module.exports = { extractPdf, buildLines, structure, findTables };
