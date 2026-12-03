/**
 * Reads a PowerPoint (.pptx): for every slide its title, text (bullets, paragraphs), tables, charts (with their data), SmartArt text,
 * pictures (with their alt text), speaker notes and footers, in reading order. A picture of each slide is drawn from what was read, because
 * a slide cannot be rendered without PowerPoint. Everything follows the file's own structure; nothing depends on the content.
 */
const crypto = require('node:crypto');
const path = require('node:path');
const yauzl = require('yauzl');
const sharp = require('sharp');
const { XMLParser } = require('fast-xml-parser');
const { MAX_PAGES, MIN_IMAGE_SIDE, MAX_IMAGES, clean, oneLine, makeItem, detectStat, plausibleStat, findUrls, safeLink } = require('./common');

const MAX_UNZIPPED = 600 * 1024 * 1024;
const PREVIEW_WIDTH = 1280;
const parser = new XMLParser({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '', removeNSPrefix: true, textNodeName: '#text', trimValues: false, parseTagValue: false, parseAttributeValue: false, processEntities: true });

function readZip(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => {
      if (error) return reject(Object.assign(new Error('The file could not be opened. It may be damaged.'), { code: 'DOCUMENT_UNREADABLE' }));
      const files = new Map();
      let total = 0;
      zip.on('error', reject);
      zip.on('end', () => resolve(files));
      zip.on('entry', (entry) => {
        if (/\/$/.test(entry.fileName)) return zip.readEntry();
        total += entry.uncompressedSize;
        if (total > MAX_UNZIPPED) { zip.close(); return reject(Object.assign(new Error('The presentation is too large to read.'), { code: 'DOCUMENT_TOO_LARGE' })); }
        if (!/\.(xml|rels|png|jpe?g|gif|webp|avif|bmp|tiff?|svg|emf|wmf)$/i.test(entry.fileName)) return zip.readEntry();
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) return reject(streamError);
          const chunks = [];
          stream.on('data', (chunk) => chunks.push(chunk));
          stream.on('end', () => { files.set(entry.fileName, Buffer.concat(chunks)); zip.readEntry(); });
          stream.on('error', reject);
        });
      });
      zip.readEntry();
    });
  });
}

/* ---- helpers over the order-preserving XML tree: a node is { tagName: [children], ':@': { attributes } } ---- */
const tagOf = (node) => Object.keys(node).find((key) => key !== ':@' && key !== '#text');
const childrenOf = (node) => (node && tagOf(node) ? node[tagOf(node)] : []) || [];
const attrsOf = (node) => (node && node[':@']) || {};
const direct = (node, name) => childrenOf(node).filter((child) => tagOf(child) === name);
const first = (node, name) => direct(node, name)[0] || null;
const deep = (node, name, out = []) => { for (const child of childrenOf(node)) { if (tagOf(child) === name) out.push(child); deep(child, name, out); } return out; };
const textOf = (node) => childrenOf(node).map((child) => (child['#text'] !== undefined ? String(child['#text']) : textOf(child))).join('');
const parse = (buffer) => parser.parse(buffer.toString('utf8'));
const root = (parsed, name) => parsed.find((node) => tagOf(node) === name) || { [name]: [] };

function relsOf(files, partPath) {
  const dir = path.posix.dirname(partPath);
  const relsPath = `${dir}/_rels/${path.posix.basename(partPath)}.rels`;
  const rels = new Map();
  if (!files.has(relsPath)) return rels;
  for (const rel of deep({ x: root(parse(files.get(relsPath)), 'Relationships').Relationships }, 'Relationship')) {
    const a = attrsOf(rel);
    if (!a.Id) continue;
    const external = a.TargetMode === 'External';
    const target = external ? null : (a.Target.startsWith('/') ? a.Target.slice(1) : path.posix.normalize(`${dir}/${a.Target}`));
    rels.set(a.Id, { type: String(a.Type || '').split('/').pop(), target, ...(external ? { url: a.Target } : {}) });
  }
  return rels;
}

const EMU_PT = 12700;

/** The runs of one paragraph as text, with its size and bullet state. */
function paragraphOf(p, rels = null) {
  let text = '';
  const links = [];
  let size = 0;
  let bold = false;
  const walk = (node) => {
    for (const child of childrenOf(node)) {
      const name = tagOf(child);
      if (name === 'r' || name === 'fld') {
        const run = first(child, 'rPr');
        const a = attrsOf(run);
        const hyper = run && first(run, 'hlinkClick');
        const hyperUrl = hyper && rels ? safeLink(rels.get(attrsOf(hyper).id)?.url) : '';
        if (a.sz) size = Math.max(size, Number(a.sz) / 100);
        if (a.b === '1' || a.b === 'true') bold = true;
        const piece = direct(child, 't').map(textOf).join('');
        text += piece;
        if (hyperUrl) links.push({ url: hyperUrl, text: oneLine(piece, 200) });
      } else if (name === 'br') text += '\n';
    }
  };
  walk(p);
  const pPr = first(p, 'pPr');
  const a = attrsOf(pPr);
  const kids = childrenOf(pPr).map(tagOf);
  return { text: clean(text), links, size, bold, level: Number(a.lvl) || 0, bullet: kids.includes('buChar') || kids.includes('buAutoNum') ? true : kids.includes('buNone') ? false : null };
}

const xfrmOf = (node) => {
  const xfrm = first(first(node, 'spPr') || node, 'xfrm') || first(node, 'xfrm');
  if (!xfrm) return null;
  const off = attrsOf(first(xfrm, 'off'));
  const ext = attrsOf(first(xfrm, 'ext'));
  if (off.x === undefined || ext.cx === undefined) return null;
  return { x: Number(off.x), y: Number(off.y), w: Number(ext.cx), h: Number(ext.cy) };
};

function chartOf(xml) {
  const space = root(parse(xml), 'chartSpace');
  const chart = first({ x: space.chartSpace }, 'chart');
  const title = oneLine(deep(first(chart, 'title') || { x: [] }, 't').map(textOf).join(' '), 200);
  const plot = first(chart, 'plotArea');
  const kind = childrenOf(plot).map(tagOf).find((name) => /Chart$/.test(name || '')) || 'chart';
  const series = deep(plot || { x: [] }, 'ser').map((ser) => {
    const cache = (node) => { const c = first(node || { x: [] }, 'strRef') || first(node || { x: [] }, 'numRef') || first(node || { x: [] }, 'strLit') || first(node || { x: [] }, 'numLit'); const holder = first(c || { x: [] }, 'strCache') || first(c || { x: [] }, 'numCache') || c; return direct(holder || { x: [] }, 'pt').map((pt) => textOf(first(pt, 'v') || { x: [] })); };
    return { name: cache(first(ser, 'tx'))[0] || '', categories: cache(first(ser, 'cat')), values: cache(first(ser, 'val')) };
  });
  const categories = series.reduce((best, s) => (s.categories.length > best.length ? s.categories : best), []);
  const length = Math.max(categories.length, ...series.map((s) => s.values.length), 0);
  const rows = [['', ...series.map((s, i) => s.name || `Series ${i + 1}`)]];
  for (let i = 0; i < length; i += 1) rows.push([categories[i] ?? String(i + 1), ...series.map((s) => s.values[i] ?? '')]);
  return { title, kind: kind.replace(/Chart$/, '') || 'chart', rows: length ? rows : [], series };
}

function tableOf(frame) {
  return deep(frame, 'tr').map((tr) => direct(tr, 'tc').map((tc) => oneLine(direct(first(tc, 'txBody') || { x: [] }, 'p').map((p) => paragraphOf(p).text).join(' '), 400)));
}

const GENERIC_NAME = /^(picture|image|graphic|content placeholder|object|group|rectangle|text placeholder|photo)\s*\d*$/i;

/** Draws a slide from what was read (positions, text, pictures, tables, charts). A drawing of the structure, not PowerPoint's own rendering. */
async function drawSlide(canvasModule, size, shapes) {
  const width = PREVIEW_WIDTH;
  const scale = width / size.cx;
  const canvas = canvasModule.createCanvas(width, Math.max(240, Math.round(size.cy * scale)));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const wrap = (text, maxWidth) => {
    const lines = [];
    for (const paragraph of String(text).split('\n')) {
      let line = '';
      for (const word of paragraph.split(' ')) {
        const attempt = line ? `${line} ${word}` : word;
        if (line && ctx.measureText(attempt).width > maxWidth) { lines.push(line); line = word; } else line = attempt;
      }
      lines.push(line);
    }
    return lines;
  };
  for (const shape of shapes) {
    const box = shape.box;
    if (!box) continue;
    const x = box.x * scale; const y = box.y * scale; const w = box.w * scale; const h = box.h * scale;
    if (shape.image) {
      try { const image = await canvasModule.loadImage(shape.image); const ratio = Math.min(w / image.width, h / image.height); ctx.drawImage(image, x + (w - image.width * ratio) / 2, y + (h - image.height * ratio) / 2, image.width * ratio, image.height * ratio); continue; } catch { /* drawn as a frame below */ }
      ctx.strokeStyle = '#c9c9c9'; ctx.strokeRect(x, y, w, h);
    } else if (shape.rows && shape.rows.length) {
      const rows = shape.rows; const cols = Math.max(...rows.map((r) => r.length), 1);
      const cw = w / cols; const rh = Math.min(h / rows.length, 40 * (width / 960));
      ctx.font = `${Math.max(11, rh * 0.42)}px sans-serif`; ctx.textBaseline = 'middle';
      rows.forEach((row, ri) => row.forEach((cell, ci) => {
        ctx.strokeStyle = '#bdbdbd'; ctx.strokeRect(x + ci * cw, y + ri * rh, cw, rh);
        ctx.fillStyle = shape.chart ? '#444' : (ri === 0 ? '#111' : '#333'); ctx.fillText(String(cell).slice(0, 28), x + ci * cw + 6, y + ri * rh + rh / 2, cw - 8);
      }));
      ctx.textBaseline = 'alphabetic';
    } else if (shape.paras && shape.paras.length) {
      let cursor = y;
      for (const para of shape.paras) {
        const px = Math.max(11, Math.min(para.size ? para.size * EMU_PT * scale : 18 * (width / 960), 64));
        ctx.font = `${para.bold ? 'bold ' : ''}${px}px sans-serif`;
        ctx.fillStyle = '#222';
        const indent = para.bullet ? px * 1.1 + para.level * px : 0;
        for (const [li, line] of wrap(para.text, w - indent).entries()) {
          cursor += px * 1.25;
          if (cursor > y + h + px) break;
          if (para.bullet && li === 0) ctx.fillText('•', x + indent - px, cursor);
          ctx.fillText(line, x + indent, cursor);
        }
        cursor += px * 0.3;
      }
    }
  }
  return canvas.toBuffer('image/png');
}

async function pictureOf(files, target) {
  const bytes = files.get(target);
  if (!bytes) return { error: 'missing' };
  if (/\.(emf|wmf)$/i.test(target)) return { error: 'unsupported' };
  try {
    const meta = await sharp(bytes).metadata();
    const width = meta.width || 0; const height = meta.height || 0;
    if (!width || !height) return { error: 'unreadable' };
    const pass = ['png', 'jpeg', 'gif', 'webp', 'heif'].includes(meta.format) && !(meta.format === 'gif' && (meta.pages || 1) > 1 && false);
    if (pass) return { buffer: bytes, mime: meta.format === 'jpeg' ? 'image/jpeg' : meta.format === 'heif' ? 'image/avif' : `image/${meta.format}`, width, height };
    return { buffer: await sharp(bytes).png().toBuffer(), mime: 'image/png', width, height };
  } catch { return { error: 'unreadable' }; }
}

async function extractPptx(buffer, { signal, progress = () => {}, onPage, maxPages = MAX_PAGES } = {}) {
  progress('reading', 0, 1);
  const files = await readZip(buffer);
  if (!files.has('ppt/presentation.xml')) throw Object.assign(new Error('This file is not a PowerPoint presentation.'), { code: 'DOCUMENT_UNREADABLE' });
  let canvasModule = null;
  try { canvasModule = require('@napi-rs/canvas'); } catch { canvasModule = null; }
  const presentation = root(parse(files.get('ppt/presentation.xml')), 'presentation');
  const sldSz = attrsOf(first({ x: presentation.presentation }, 'sldSz'));
  const size = { cx: Number(sldSz.cx) || 9144000, cy: Number(sldSz.cy) || 5143500 };
  const presRels = relsOf(files, 'ppt/presentation.xml');
  const order = deep({ x: presentation.presentation }, 'sldId').map((node) => presRels.get(attrsOf(node).id)?.target).filter((target) => target && files.has(target));
  if (!order.length) throw Object.assign(new Error('The presentation has no slides.'), { code: 'DOCUMENT_EMPTY' });
  const warnings = [];
  const total = Math.min(order.length, maxPages);
  if (order.length > maxPages) warnings.push(`Only the first ${maxPages} of ${order.length} slides were read.`);
  const core = files.has('docProps/core.xml') ? parse(files.get('docProps/core.xml')) : [];
  const prop = (name) => oneLine(deep({ x: core }, name).map(textOf).join(' '), 200);
  const metadata = { title: prop('title'), author: prop('creator'), subject: prop('subject'), created: prop('created'), modified: prop('modified'), pageCount: order.length };

  const seenPictures = new Map();
  let imageCount = 0;
  const sizes = [];

  for (let index = 0; index < total; index += 1) {
    if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' });
    const n = index + 1;
    const slidePath = order[index];
    progress('text', n, total);
    const slide = root(parse(files.get(slidePath)), 'sld');
    const rels = relsOf(files, slidePath);
    const tree = first(first({ x: slide.sld }, 'cSld') || { x: [] }, 'spTree') || { x: [] };
    const entries = []; // { key, kind, item fields, shape drawing data }
    const newImages = [];
    let seq = 0;
    let order_ = 0;

    const walk = async (container) => {
      for (const node of childrenOf(container)) {
        const name = tagOf(node);
        order_ += 1;
        if (name === 'grpSp') { await walk(node); continue; }
        const box = xfrmOf(node);
        if (name === 'sp') {
          const nvPr = first(first(node, 'nvSpPr') || { x: [] }, 'nvPr');
          const ph = attrsOf(first(nvPr || { x: [] }, 'ph'));
          const phType = ph.type || (nvPr && first(nvPr, 'ph') ? 'body' : '');
          const paras = direct(first(node, 'txBody') || { x: [] }, 'p').map((p) => paragraphOf(p, rels)).filter((p) => p.text);
          const shapeLink = safeLink(rels.get(attrsOf(first(first(first(node, 'nvSpPr') || { x: [] }, 'cNvPr') || { x: [] }, 'hlinkClick') || { x: [] }).id)?.url);
          if (!paras.length) continue;
          entries.push({ order: order_, box, phType, paras, shapeLink, kind: 'text' });
        } else if (name === 'pic') {
          const props = attrsOf(first(first(node, 'nvPicPr') || { x: [] }, 'cNvPr'));
          const blip = attrsOf(first(first(node, 'blipFill') || { x: [] }, 'blip'));
          const target = rels.get(blip.embed)?.target;
          if (!target) continue;
          entries.push({ order: order_, box, kind: 'image', target, link: safeLink(rels.get(attrsOf(first(first(first(node, 'nvPicPr') || { x: [] }, 'cNvPr') || { x: [] }, 'hlinkClick') || { x: [] }).id)?.url), alt: oneLine(props.descr || '', 300) || (GENERIC_NAME.test(oneLine(props.name || '')) ? '' : oneLine(props.title || props.name || '', 200)) });
        } else if (name === 'graphicFrame') {
          const props = attrsOf(first(first(node, 'nvGraphicFramePr') || { x: [] }, 'cNvPr'));
          const data = first(first(node, 'graphic') || { x: [] }, 'graphicData');
          const uri = String(attrsOf(data).uri || '');
          const frame = box || xfrmOf({ x: [first(node, 'xfrm')].filter(Boolean) }) || (() => { const x = first(node, 'xfrm'); if (!x) return null; const off = attrsOf(first(x, 'off')); const ext = attrsOf(first(x, 'ext')); return { x: Number(off.x), y: Number(off.y), w: Number(ext.cx), h: Number(ext.cy) }; })();
          if (/table$/.test(uri)) entries.push({ order: order_, box: frame, kind: 'table', rows: tableOf(data) });
          else if (/chart$/.test(uri)) {
            const target = rels.get(attrsOf(first(data, 'chart')).id)?.target;
            if (target && files.has(target)) entries.push({ order: order_, box: frame, kind: 'chart', chart: chartOf(files.get(target)), alt: oneLine(props.descr || '', 300) });
          } else if (/diagram$/.test(uri)) {
            const target = rels.get(attrsOf(first(data, 'relIds')).dm)?.target;
            if (target && files.has(target)) {
              const points = deep({ x: root(parse(files.get(target)), 'dataModel').dataModel }, 'pt').filter((pt) => !/^(parTrans|sibTrans|pres)$/.test(attrsOf(pt).type || ''));
              const texts = points.map((pt) => oneLine(deep(pt, 't').map(textOf).join(' '), 300)).filter(Boolean);
              if (texts.length) entries.push({ order: order_, box: frame, kind: 'diagram', texts, alt: oneLine(props.descr || '', 300) });
            }
          }
        }
      }
    };
    await walk(tree);

    // Reading order: the title first, then by position (rows of the slide, left to right); shapes with no position keep their place in the file.
    let lastKey = 0;
    for (const entry of entries) {
      entry.key = entry.box ? Math.round((entry.box.y / size.cy) * 20) + (entry.box.x / size.cx) * 0.5 : lastKey + 0.001 * entry.order;
      if (/^(title|ctrTitle)$/.test(entry.phType)) entry.key = -1;
      lastKey = entry.key;
    }
    entries.sort((a, b) => a.key - b.key);

    const sizesHere = entries.flatMap((entry) => (entry.paras || []).map((p) => p.size).filter(Boolean));
    const median = sizesHere.length ? sizesHere.slice().sort((a, b) => a - b)[Math.floor(sizesHere.length / 2)] : 0;
    if (median) sizes.push(median);
    const items = [];
    const shapes = [];
    let heading = null;
    let chars = 0;
    let bigPicture = null;
    const hasTitle = entries.some((entry) => /^(title|ctrTitle)$/.test(entry.phType));
    const slideLinks = [];
    let cur = null;
    const bboxOf = (box) => (box && box.w > 0 && box.h > 0 ? [Math.max(0, box.x / size.cx), Math.max(0, box.y / size.cy), Math.min(1, (box.x + box.w) / size.cx), Math.min(1, (box.y + box.h) / size.cy)] : undefined);
    const add = (fields) => {
      seq += 1;
      const paras = cur?.paras;
      const format = paras?.length ? { size: Math.max(0, ...paras.map((p) => p.size || 0)) || undefined, bold: paras.some((p) => p.bold) || undefined } : undefined;
      const found = (paras || []).flatMap((p) => p.links || []);
      const links = [...found, ...(cur?.shapeLink ? [{ url: cur.shapeLink, text: oneLine(paras?.map((p) => p.text).join(' ') || '', 200) }] : [])];
      const item = makeItem(n, seq, { ...fields, ...(bboxOf(cur?.box) ? { bbox: bboxOf(cur.box) } : {}), ...(format && (format.size || format.bold) ? { format } : {}), ...(links.length && fields.type !== 'metadata' ? { links } : {}), ...(heading && fields.type !== 'heading' ? { under: heading.id } : {}) });
      for (const link of links) if (!slideLinks.some((entry) => entry.url === link.url && entry.text === link.text)) slideLinks.push({ ...link, bbox: item.bbox });
      items.push(item);
      return item;
    };

    for (const entry of entries) {
      cur = entry;
      if (entry.kind === 'text') {
        const { paras, phType } = entry;
        chars += paras.reduce((sum, p) => sum + p.text.length, 0);
        shapes.push({ box: entry.box, paras });
        if (/^(ftr|dt|sldNum|hdr)$/.test(phType)) { add({ type: 'metadata', kind: phType === 'ftr' ? 'footer' : phType === 'dt' ? 'date' : phType === 'sldNum' ? 'slide number' : 'header', text: oneLine(paras.map((p) => p.text).join(' ')) }); continue; }
        if (/^(title|ctrTitle)$/.test(phType) || phType === 'subTitle') { const item = add({ type: 'heading', level: phType === 'subTitle' ? 2 : 1, text: oneLine(paras.map((p) => p.text).join(' ')) }); if (phType !== 'subTitle') heading = item; continue; }
        const whole = paras.map((p) => p.text).join('\n');
        const stat = paras.length <= 2 ? plausibleStat(detectStat(paras.map((p) => p.text).join(' '))) : null;
        if (stat) { add({ type: 'stat', text: oneLine(whole), value: stat.value, label: stat.label }); continue; }
        const listy = paras.length >= 2 && paras.some((p) => p.bullet === true || p.level > 0) || (/^(body|obj)$/.test(phType) && paras.length >= 2 && paras.every((p) => p.bullet !== false));
        if (listy) {
          const entriesList = paras.map((p) => ({ text: oneLine(p.text, 600), level: p.level }));
          add({ type: 'list', listItems: entriesList.map((e) => e.text), levels: entriesList.map((e) => e.level), text: entriesList.map((e) => `${'  '.repeat(e.level)}• ${e.text}`).join('\n') });
          continue;
        }
        for (const para of paras) {
          const words = para.text.split(/\s+/).length;
          const big = !hasTitle ? true : false;
          const isHeading = words <= 12 && ((median && para.size >= median * 1.35 && para.size >= 20) || (para.bold && paras.length === 1 && words <= 8 && para.size >= 18)) && !(big && heading);
          if (isHeading) { const item = add({ type: 'heading', level: 2, text: oneLine(para.text) }); if (!heading) heading = item; } else add({ type: 'paragraph', text: clean(para.text) });
        }
      } else if (entry.kind === 'image') {
        const picture = await pictureOf(files, entry.target);
        if (picture.error) { warnings.push(`A picture on slide ${n} could not be read (${picture.error === 'unsupported' ? 'EMF/WMF vector pictures are not supported; export it as PNG' : picture.error}).`); continue; }
        if (Math.min(picture.width, picture.height) < MIN_IMAGE_SIDE) continue;
        const hash = crypto.createHash('sha1').update(picture.buffer).digest('hex');
        let record = seenPictures.get(hash);
        if (!record) {
          if (imageCount >= MAX_IMAGES) { if (!warnings.some((w) => /pictures were read/.test(w))) warnings.push(`Only the first ${MAX_IMAGES} pictures were read.`); continue; }
          imageCount += 1;
          record = { id: `img-${imageCount}`, hash, pages: [], width: picture.width, height: picture.height, mime: picture.mime, bytes: picture.buffer.length };
          seenPictures.set(hash, record);
          newImages.push({ ...record, buffer: picture.buffer, page: n });
        }
        record.pages.push(n);
        shapes.push({ box: entry.box, image: picture.buffer });
        const area = entry.box ? (entry.box.w * entry.box.h) / (size.cx * size.cy) : 0;
        const item = add({ type: 'image', imageId: record.id, width: picture.width, height: picture.height, ...(entry.alt ? { alt: entry.alt } : {}), ...(record.pages.length > 1 ? { repeatedOn: record.pages.length } : {}) });
        if (area >= 0.55) bigPicture = item;
        if (entry.link) slideLinks.push({ url: entry.link, text: entry.alt || 'Picture', bbox: item.bbox });
      } else if (entry.kind === 'table') {
        if (!entry.rows.length) continue;
        shapes.push({ box: entry.box, rows: entry.rows });
        add({ type: 'table', rows: entry.rows, headerRow: true, text: entry.rows.map((row) => row.join(' | ')).join('\n') });
      } else if (entry.kind === 'chart') {
        shapes.push({ box: entry.box, rows: entry.chart.rows.slice(0, 12), chart: true });
        add({ type: 'chart', chartKind: entry.chart.kind, title: entry.chart.title, rows: entry.chart.rows, headerRow: true, ...(entry.alt ? { alt: entry.alt } : {}), text: [entry.chart.title && `Chart: ${entry.chart.title}`, ...entry.chart.rows.map((row) => row.join(' | '))].filter(Boolean).join('\n') });
      } else if (entry.kind === 'diagram') {
        add({ type: 'diagram', listItems: entry.texts, text: entry.texts.join('\n'), ...(entry.alt ? { alt: entry.alt } : {}) });
      }
    }

    cur = null;
    const known = new Set(slideLinks.map((link) => link.url));
    for (const item of items) for (const found of findUrls(item.text)) if (!known.has(found.url) && safeLink(found.url)) { known.add(found.url); slideLinks.push({ ...found, bbox: item.bbox, source: 'text' }); }
    for (const link of slideLinks) add({ type: 'link', url: link.url, text: link.text || link.url, ...(link.bbox ? { bbox: link.bbox } : {}), linkSource: link.source || 'hyperlink' });

    // Speaker notes belong to the slide but are kept apart: they are often not meant for the public.
    const notesTarget = [...rels.values()].find((rel) => rel.type === 'notesSlide')?.target;
    if (notesTarget && files.has(notesTarget)) {
      const notes = root(parse(files.get(notesTarget)), 'notes');
      const parts = deep({ x: notes.notes }, 'sp').filter((sp) => { const type = attrsOf(first(first(first(sp, 'nvSpPr') || { x: [] }, 'nvPr') || { x: [] }, 'ph')).type; return type === 'body' || type === undefined && false; }).map((sp) => direct(first(sp, 'txBody') || { x: [] }, 'p').map((p) => paragraphOf(p).text).filter(Boolean).join('\n')).filter(Boolean);
      if (parts.length) add({ type: 'note', text: clean(parts.join('\n')) });
    }

    const scanned = Boolean(bigPicture) && chars < 25;
    let preview = null;
    if (canvasModule) {
      try {
        const drawn = await drawSlide(canvasModule, size, shapes);
        const meta = await sharp(drawn).metadata();
        preview = { buffer: await sharp(drawn).jpeg({ quality: 80 }).toBuffer(), mime: 'image/jpeg', width: meta.width, height: meta.height };
      } catch (error) { if (!warnings.some((w) => /previews/.test(w))) warnings.push(`Slide previews could not be drawn (${String(error.message).slice(0, 120)}).`); }
    }
    progress('images', n, total);
    progress('tables', n, total);
    const title = items.find((item) => item.type === 'heading')?.text || oneLine(items.find((item) => item.text && item.type !== 'metadata')?.text || '', 80);
    await onPage({
      number: n, kind: 'slide', title, width: Math.round(size.cx / EMU_PT), height: Math.round(size.cy / EMU_PT), preview, items, newImages,
      scanned, needsVision: scanned, visionImageId: scanned ? bigPicture.imageId : null, vectorOps: 0, chars, hasImages: items.some((item) => item.type === 'image')
    });
  }
  return { metadata, pageCount: total, warnings };
}

module.exports = { extractPptx, readZip, xml: { tagOf, childrenOf, attrsOf, direct, first, deep, textOf, parse, root, relsOf, chartOf, pictureOf } };
