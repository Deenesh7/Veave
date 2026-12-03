/**
 * Browser research for any prompt bar that is not the full generation job (chat agent, code-workspace assistant, ...).
 * The same worker, the same browser tools and the same safety rules as a generation job; the result is a block of text added to the
 * instruction the model is given, so an edit that needs real facts ("add the faculty page", "write our history") is written from the web.
 * Returns null when the instruction needs nothing from the web, or when the research could not run (it never blocks the edit).
 */
const logger = require('../../../utils/logger');
const worker = require('../workers/browserResearchWorker');
const { makeAsk } = require('../workers/modelClients');

const enabled = (env = process.env) => String(env.BROWSER_RESEARCH || 'true').toLowerCase() !== 'false';

/** Cheap pre-check so ordinary style edits ("make the button blue") never pay for a model call. */
const FACTUAL = /\b(research|look ?up|find|real|actual|official|accurate|true|facts?|information|history|founder|founded|faculty|staff|team|leadership|principal|dean|director|chancellor|departments?|courses?|programmes?|programs?|achievements?|awards?|accreditations?|rankings?|campus|infrastructure|facilities|hospital|address|contact details|testimonials?|news|events?|images? of|photos? of|pictures? of|logo of|about (?:the |our )?(?:college|university|school|company|institute|hospital|clinic|firm|team))\b/i;
const UI_WORDS = new Set(['button', 'hero', 'home', 'navbar', 'header', 'footer', 'about', 'contact', 'section', 'page', 'card', 'cards', 'react', 'tailwind', 'css', 'html', 'make', 'add', 'change', 'remove', 'the', 'this', 'that', 'please', 'also', 'and', 'with', 'for', 'dark', 'light', 'blue', 'red', 'green', 'primary', 'secondary', 'menu', 'logo', 'image', 'images', 'text', 'font', 'color', 'colour']);

function editNeedsResearch(prompt, projectName = '') {
  const text = String(prompt || '');
  if (text.length < 12) return false;
  if (FACTUAL.test(text)) return true;
  if (/["“][^"”]{3,80}["”]/.test(text)) return true;
  const inner = text.replace(/^\s*\S+\s+/, '');
  const proper = (inner.match(/\b[A-Z][a-z]{3,}(?:\s+[A-Z][a-z]{2,})+/g) || []).filter((name) => !name.toLowerCase().split(' ').every((word) => UI_WORDS.has(word)));
  if (proper.length) return true;
  return Boolean(projectName) && text.toLowerCase().includes(String(projectName).toLowerCase());
}

/** The validated real images, as a short list the model may use by address (they were downloaded and checked during research). */
function imageList(research) {
  if (!research?.images?.length) return '';
  return `VALIDATED REAL IMAGES (found and checked by the research browser; use these exact addresses when a picture is needed, with the honest caption; never present them as something they are not):\n${research.images.map((image) => `- ${image.url} | ${image.section} | ${image.width}x${image.height} | ${image.caption || image.alt || ''} | source: ${image.sourcePage || 'unknown'} | licence: ${image.license?.status || 'unknown'}`).join('\n')}`;
}

/**
 * @param input { prompt, projectName, signal, onStep(text), mode, model, limits, env }
 * @returns {Promise<null | { block: string, research: object, summary: string }>}
 */
async function researchForPrompt({ prompt, projectName = '', signal = null, onStep = () => {}, mode = 'edit', model, limits = {}, env = process.env } = {}) {
  if (!enabled(env) || !process.env.OPENROUTER_API_KEY) return null;
  if (mode === 'edit' && !editNeedsResearch(prompt, projectName)) return null;
  try {
    const result = await worker.runBrowserResearch({
      prompt, mode, projectName, signal, model, onStep, env, saveImages: false, ask: makeAsk({ model, maxTokens: 900, signal }),
      // A chat edit is interactive: a smaller budget than a whole-site generation.
      limits: { maxIterations: 16, maxPages: 10, maxSearches: 6, maxImageSearches: 3, maxImageInspections: 16, maxSelectedImages: 6, totalTimeoutMs: 150000, ...limits },
      log: { info: (m) => logger.info(`edit research: ${m}`), warn: (m) => logger.warn(`edit research: ${m}`), error: (m) => logger.error(`edit research: ${m}`) }
    });
    if (!result) return null;
    const images = imageList(result.research);
    return { block: [result.researchBlock, images].filter(Boolean).join('\n\n'), research: result.research, summary: `${result.evidence.pages} page(s), ${result.evidence.verified} verified fact(s), ${result.research.images.length} image(s)` };
  } catch (error) {
    if (signal?.aborted) throw error;
    logger.warn(`Edit research skipped: ${error.message}`);
    return null;
  }
}

module.exports = { researchForPrompt, editNeedsResearch, imageList };
