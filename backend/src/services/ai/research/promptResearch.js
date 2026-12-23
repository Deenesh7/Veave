/**
 * Browser research for any prompt bar that is not the full generation job (chat agent, code-workspace assistant, ...).
 * The same worker, the same browser tools and the same safety rules as a generation job; the result is a block of text added to the
 * instruction the model is given, so an edit that needs real facts ("add the faculty page", "write our history") is written from the web.
 * What may be researched (facts, photographs, both or neither) is decided by the task's research plan (researchPolicy.js), made from what the
 * result needs. Returns null when the plan authorises nothing, or when the research could not run (it never blocks the edit).
 */
const logger = require('../../../utils/logger');
const researchPolicy = require('./researchPolicy');
const worker = require('../workers/browserResearchWorker');
const { makeAsk } = require('../workers/modelClients');

const enabled = (env = process.env) => String(env.BROWSER_RESEARCH || 'true').toLowerCase() !== 'false';

/** The validated real images, as a short list the model may use by address (they were downloaded and checked during research). */
function imageList(research) {
  if (!research?.images?.length) return '';
  return `VALIDATED REAL IMAGES (found and checked by the research browser; use these exact addresses when a picture is needed, with the honest caption; never present them as something they are not):\n${research.images.map((image) => `- ${image.url} | ${image.section} | ${image.width}x${image.height} | ${image.caption || image.alt || ''} | source: ${image.sourcePage || 'unknown'} | licence: ${image.license?.status || 'unknown'}`).join('\n')}`;
}

/**
 * @param input { prompt, projectName, signal, onStep(text), mode, model, limits, env }
 * @returns {Promise<null | { block: string, research: object, summary: string }>}
 */
async function researchForPrompt({ prompt, projectName = '', signal = null, onStep = () => {}, mode = 'edit', model, limits = {}, env = process.env, policy = null } = {}) {
  if (!enabled(env) || !process.env.OPENROUTER_API_KEY) return null;
  // No plan, or a plan that authorises neither facts nor photographs: the web is not touched.
  if (!researchPolicy.permits(policy, 'content') && !researchPolicy.permits(policy, 'images')) {
    researchPolicy.skipped(policy, 'content', 'edit-research'); researchPolicy.skipped(policy, 'images', 'edit-research');
    return null;
  }
  try {
    const result = await worker.runBrowserResearch({
      prompt, mode, projectName, signal, model, onStep, env, saveImages: false, policy, ask: makeAsk({ model, maxTokens: 900, signal }),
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

/**
 * The research plan for a prompt bar that has no intent reading of its own (chat, the code assistant, the agents): one small call of the
 * same kind the intent step makes, with what the project already contains as context.
 */
async function planFor({ prompt, project = null, workflow = 'chat', selection = '', hasAttachments = false, signal = null, deps = {} } = {}) {
  // Research is switched off for the deployment: nothing is decided and no model is asked.
  if (!enabled() || !process.env.OPENROUTER_API_KEY) return researchPolicy.build({ workflow, decidedBy: 'none', needs: null });
  const pages = (project?.files || []).filter((file) => /^src\/pages\//.test(file.path || '')).map((file) => file.path.split('/').pop().replace(/\.\w+$/, '')).slice(0, 20);
  return researchPolicy.decide({
    instruction: prompt, workflow, signal, deps,
    context: { projectName: project?.name || '', summary: project?.files?.length ? `an existing website${pages.length ? ` with the pages ${pages.join(', ')}` : ''}` : 'no files yet', selection, hasAttachments },
    switches: { content: enabled(), images: enabled() }
  });
}

module.exports = { researchForPrompt, planFor, imageList };
