/** The Node readers as engines: Office files read from their own XML (no program needed). */
const pptxExtractor = require('../pptxExtractor');
const office = require('../officeExtractors');

const wrap = (name, formats, fn) => ({ name, formats, available: async () => true, run: ({ buffer, ctx }) => fn(buffer, { signal: ctx.signal, progress: ctx.progress, onPage: ctx.onPage }) });

module.exports = {
  ooxmlPptx: wrap('ooxml', ['pptx'], pptxExtractor.extractPptx),
  ooxmlDocx: wrap('ooxml', ['docx'], office.extractDocx),
  ooxmlXlsx: wrap('ooxml', ['xlsx'], office.extractXlsx)
};
