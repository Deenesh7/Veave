/** Does the owner want the selected content ADDED to the page, or the page REWRITTEN from it? Read from the owner's own words by the model the site already uses. */
const logger = require('../../../utils/logger');

const SYSTEM = [
  'The owner of a website chose content from a document and wrote a request about one page of their site.',
  'Decide what they want done to the page: "replace" when they want the page\'s current content swapped for this content (rewrite, redo, rebuild, change the page into it, make it only about it), or "append" when they want the content added next to what is there, or when there is no sign they want existing content removed.',
  'Judge by meaning, in any language. Answer with JSON only: {"mode":"append"|"replace","reason": string (one short sentence)}.'
].join('\n');

async function decideMode({ note = '', deps = {} } = {}) {
  const words = String(note || '').trim();
  if (!words) return { mode: 'append', source: 'default', reason: 'No request was written: the content is added to the page.' };
  try {
    if (deps.decideMode) { const answer = await deps.decideMode(words); return { mode: answer.mode === 'replace' ? 'replace' : 'append', source: 'test', reason: answer.reason || '' }; }
    const llm = require('../../llm').getProvider();
    const { data } = await llm.generateStructured({ system: SYSTEM, user: words.slice(0, 1500), temperature: 0, maxTokens: 120 });
    if (data && (data.mode === 'replace' || data.mode === 'append')) return { mode: data.mode, source: 'model', reason: String(data.reason || '').slice(0, 200) };
  } catch (error) { logger.warn(`Could not read whether the content replaces the page: ${error.message}`); }
  return { mode: 'append', source: 'default', reason: 'The request could not be read, so the content is added to the page.' };
}

module.exports = { decideMode };
