/**
 * "Make a picture from a description" for the Change this image box: one text-to-image request, billed only when a picture really
 * came back, then stored in the site's library exactly like an uploaded photo (the owner previews it and decides to use it).
 */
const AIUsage = require('../../models/AIUsage');
const imageGen = require('./templateImageGenerator');
const uploads = require('./templateUploadService');
const { getSite, idOf } = require('./templateSiteService');
const billing = require('../billing/usageService');
const aiContext = require('../../utils/aiContext');
const { ValidationError } = require('../../utils/errors');
const logger = require('../../utils/logger');

const MIN = 3;
const MAX = 500;
const ASPECTS = Object.keys(imageGen.SIZES);

const slug = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'picture';

async function generateFromPrompt({ user, siteId, prompt, aspect = '16:9', signal }) {
  const text = String(prompt || '').replace(/\s+/g, ' ').trim();
  if (text.length < MIN) throw new ValidationError('Describe the picture you want (a few words are enough).');
  if (text.length > MAX) throw new ValidationError(`Keep the description under ${MAX} characters.`);
  if (!imageGen.isEnabled()) throw new ValidationError('AI picture generation is not available right now.');
  const site = await getSite(user, siteId);
  await require('./templateSiteService').assertAiAllowed(user, site);
  const userId = idOf(user);
  const projectId = site.projectId;
  const credits = imageGen.creditsPerImage();
  await billing.assertCanSpendCredits(userId, credits, { projectId });

  const shape = ASPECTS.includes(aspect) ? aspect : '16:9';
  // The owner's lasting rules go with the description (the picture model is told to use only those that concern pictures).
  const memory = await require('../context/projectMemoryStage').forProject({ projectId, prompt: text, model: null, size: 'element' });
  const rules = memory.applicable.map((rule) => rule.meaning || rule.text).join('; ').slice(0, 600);
  const subject = rules ? `${text}. The owner's lasting rules for this website (apply only those that concern pictures): ${rules}` : text;
  const made = await aiContext.run({ userId, projectId, feature: 'Picture from prompt' }, () => imageGen.generateImage({ plan: {}, subject, aspect: shape, signal }));
  try {
    await AIUsage.create({ userId, projectId, model: made.model, provider: 'openrouter', inputTokens: made.usage.promptTokens, outputTokens: made.usage.completionTokens, totalTokens: 0, cost: made.usage.cost, usageSource: 'reported' });
    await billing.chargeFixedCredits(userId, credits, { projectId });
  } catch (error) { logger.error(`Could not bill the picture made from a prompt: ${error.message}`); }

  const { photo } = await uploads.addUpload({ user, siteId, buffer: made.buffer, originalName: `ai-${slug(text)}.jpg` });
  return { ...photo, alt: photo.alt || text.slice(0, 120) };
}

module.exports = { generateFromPrompt, MIN, MAX };
