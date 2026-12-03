/**
 * The extraction engines behind one door. Each engine is an adapter ({ name, formats, available(), run({ buffer, format, ctx }) }) that can be
 * replaced on its own. For every format there is an ordered plan: the first engine that is installed and succeeds wins, an engine that fails
 * hands over to the next (what it had already emitted is thrown away first), and every step is written to the extraction log.
 *
 *   pdf   docling+pdfjs -> pdfjs -> pymupdf (AGPL, only when allowed)
 *   pptx  python-pptx -> ooxml -> docling          docx / xlsx  ooxml -> docling
 *   doc, xls, ppt  LibreOffice converts them, then the plan of the new format runs
 *   image  image (then text recognition)           html  beautifulsoup -> html-parser           web  playwright crawl
 */
const runner = require('./pythonRunner');
const libreoffice = require('./libreoffice');
const ocr = require('./ocr');
const python = require('./pythonAdapters');
const pdf = require('./pdfAdapters');
const nodeAdapters = require('./nodeAdapters');
const { image } = require('./imageAdapter');
const web = require('./webAdapter');
const pptxExtractor = require('../pptxExtractor');
const pdfExtractor = require('../pdfExtractor');

const FATAL = new Set(['CANCELLED', 'DOCUMENT_ENCRYPTED', 'DOCUMENT_TOO_LARGE']);

const htmlParser = { name: 'html-parser', formats: ['html'], available: async () => true, run: ({ buffer, ctx }) => web.readHtmlFile(buffer, { ctx }) };
const crawler = { name: 'playwright', formats: ['web'], available: async () => true, run: ({ ctx, url, options, deps }) => web.crawl({ entry: url, options, ctx, deps }) };

const legacy = {
  name: 'libreoffice', formats: ['doc', 'xls', 'ppt'],
  available: () => libreoffice.available(),
  async run({ buffer, format, ctx, deps }) {
    const to = libreoffice.OUTPUT_OF[format];
    ctx.progress('reading', 0, 1);
    const converted = await libreoffice.convert(buffer, format, to);
    ctx.log?.({ level: 'info', engine: 'libreoffice', message: `Converted the .${format} file to .${to}.` });
    return extract({ format: to, buffer: converted, ctx, deps });
  }
};

const REGISTRY = {
  'docling+pdfjs': pdf.doclingWithPdfjs, pdfjs: pdf.pdfjs, pymupdf: python.pymupdf,
  'python-pptx': python.pythonPptx, ooxml: null, docling: python.doclingOffice,
  libreoffice: legacy, image, beautifulsoup: python.pythonHtml, 'html-parser': htmlParser, playwright: crawler
};
const PLANS = {
  pdf: ['docling+pdfjs', 'pdfjs', 'pymupdf'],
  pptx: ['python-pptx', 'ooxml', 'docling'],
  docx: ['ooxml', 'docling'],
  xlsx: ['ooxml', 'docling'],
  doc: ['libreoffice'], xls: ['libreoffice'], ppt: ['libreoffice'],
  image: ['image'],
  html: ['beautifulsoup', 'html-parser'],
  web: ['playwright']
};

const adapterFor = (name, format) => (name === 'ooxml' ? { pptx: nodeAdapters.ooxmlPptx, docx: nodeAdapters.ooxmlDocx, xlsx: nodeAdapters.ooxmlXlsx }[format] : REGISTRY[name]);

/** The engines to try for a format, in order, with the ones that are not installed or switched off removed. */
async function plan(format, deps = {}) {
  const override = process.env[`DOCUMENT_ENGINES_${String(format).toUpperCase()}`];
  const disabled = new Set(String(process.env.DOCUMENT_DISABLED_ENGINES || '').split(',').map((name) => name.trim()).filter(Boolean));
  const names = (override ? override.split(',').map((name) => name.trim()).filter(Boolean) : PLANS[format] || []).filter((name) => !disabled.has(name));
  const list = [];
  for (const name of names) {
    const adapter = adapterFor(name, format);
    if (!adapter || !adapter.formats.includes(format)) continue;
    if (deps.engines && !deps.engines.includes(name)) continue;
    let ok = false;
    try { ok = await adapter.available(); } catch { ok = false; }
    if (ok) list.push(adapter);
  }
  return list;
}

/**
 * Reads `buffer` (or, for 'web', crawls `url`) with the first engine of the plan that works.
 * ctx: { signal, progress(stage, done, total), onPage(page), reset(), log(entry) }.
 * Resolves { metadata, pageCount, warnings, engine, attempts, ... } (an engine may add more, e.g. linkedDocuments).
 */
async function extract({ format, buffer, url, options, ctx, deps = {} }) {
  if (deps.extract) return deps.extract(buffer, { signal: ctx.signal, progress: ctx.progress, onPage: ctx.onPage });
  const engines = await plan(format, deps);
  if (!engines.length) {
    const message = ['doc', 'xls', 'ppt'].includes(format)
      ? `Old .${format} files need LibreOffice, which is not installed on this server. Save the file as .${libreoffice.OUTPUT_OF[format]} and upload that.`
      : `No engine is available to read ${format} files.`;
    throw Object.assign(new Error(message), { code: ['doc', 'xls', 'ppt'].includes(format) ? 'LEGACY_UNSUPPORTED' : 'NO_ENGINE' });
  }
  const attempts = [];
  let lastError = null;
  let previews;
  for (const engine of engines) {
    ctx.engine = engine.name;
    ctx.log?.({ level: 'info', engine: engine.name, message: `Reading as ${format} with ${engine.name}.` });
    const started = Date.now();
    try {
      if (format === 'pptx' && previews === undefined && engine.name !== 'ooxml') previews = (await pptxPreviews(buffer, ctx, deps)) || null;
      const previewOf = previews || undefined;
      const result = await engine.run({ buffer, format, url, options, ctx, deps, previewOf });
      attempts.push({ engine: engine.name, ok: true, ms: Date.now() - started });
      ctx.log?.({ level: 'info', engine: engine.name, message: `Finished with ${engine.name} in ${Date.now() - started} ms (${result.pageCount} ${result.pageCount === 1 ? 'page' : 'pages'}).` });
      return { ...result, engine: result.engine || engine.name, attempts };
    } catch (error) {
      attempts.push({ engine: engine.name, ok: false, ms: Date.now() - started, error: String(error.message).slice(0, 200) });
      ctx.log?.({ level: 'warn', engine: engine.name, message: `${engine.name} failed: ${String(error.message).slice(0, 240)}` });
      if (FATAL.has(error?.code)) throw error;
      lastError = error;
      await ctx.reset?.();
    }
  }
  throw lastError || new Error('The document could not be read.');
}

/**
 * Pictures of the slides: LibreOffice's own rendering (through PDF) when it is installed, else the drawing made from the slide's content.
 * Returns a function (slideNumber) -> preview, or undefined when none could be made (the engine then draws its own).
 */
async function pptxPreviews(buffer, ctx, deps = {}) {
  const previews = new Map();
  try {
    if (!deps.noPreviews && await libreoffice.available()) {
      const pdfBuffer = await libreoffice.convert(buffer, 'pptx', 'pdf', { timeoutMs: 240000 });
      await pdfExtractor.extractPdf(pdfBuffer, { signal: ctx.signal, progress: () => {}, onPage: async (page) => { if (page.preview) previews.set(page.number, page.preview); } });
    }
  } catch (error) { if (error?.code === 'CANCELLED') throw error; ctx.log?.({ level: 'warn', engine: 'libreoffice', message: `Slides could not be rendered: ${String(error.message).slice(0, 160)}` }); }
  if (!previews.size) {
    try { await pptxExtractor.extractPptx(buffer, { signal: ctx.signal, progress: () => {}, onPage: async (page) => { if (page.preview) previews.set(page.number, page.preview); } }); } catch (error) { if (error?.code === 'CANCELLED') throw error; }
  }
  return previews.size ? async (number) => previews.get(number) || null : undefined;
}

/** What is installed, for the status page and the logs: [{ name, formats, available, license }]. */
async function status() {
  const python = await runner.health();
  const licence = { 'docling+pdfjs': 'MIT + Apache-2.0', pdfjs: 'Apache-2.0', pymupdf: 'AGPL-3.0 (off unless VEAVE_ALLOW_AGPL=1)', 'python-pptx': 'MIT', ooxml: 'built in', docling: 'MIT', libreoffice: 'MPL-2.0', image: 'built in', beautifulsoup: 'MIT', 'html-parser': 'MIT (linkedom)', playwright: 'Apache-2.0' };
  const out = [];
  for (const [name, adapter] of Object.entries(REGISTRY)) {
    const list = adapter ? [adapter] : [nodeAdapters.ooxmlPptx];
    let available = false;
    try { available = await list[0].available(); } catch { available = false; }
    out.push({ name, formats: name === 'ooxml' ? ['pptx', 'docx', 'xlsx'] : list[0].formats, available, license: licence[name] || '' });
  }
  out.push({ name: 'paddleocr', formats: ['ocr'], available: await ocr.available(), license: 'Apache-2.0' });
  return { python: python.python || null, engines: out };
}

module.exports = { extract, plan, status, PLANS };
