/**
 * Reads what a message does to the project's lasting rules when the full intent step did not run in the same call (the intent engine is
 * off, the job is a new site or a clone, or its answer had no memory part). One small structured model call with the same instructions
 * the intent step uses (memoryOps.SPEC): the judgement is the model's, in any language. When no model can be reached nothing is guessed:
 * the result says "unavailable" and no rule is created, changed or ended.
 */
const memoryOps = require('./memoryOps');
const logger = require('../../utils/logger');

const SYSTEM = `You read ONE message from the owner of a website project. You do not edit anything. Your only job is project memory: say whether the message sets, replaces, ends or temporarily lifts a LASTING RULE of the project.

${memoryOps.SPEC}

Answer with ONE JSON object: {"memory_ops": [...], "act_now": true|false}.`;

let override = null;
/** Tests replace the model with a function (messages) => text. */
function setAsk(fn) { override = fn; }
function askFn(deps = {}) {
  if (deps.askMemory) return deps.askMemory;
  if (override) return async (messages) => ({ content: await override(messages), usage: null });
  if (!(process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY !== 'your_openrouter_api_key')) return null;
  return require('../ai/intentUnderstandingService').askModel();
}
const enabled = () => String(process.env.MEMORY_READER || 'on').toLowerCase() !== 'off';

/** The memory part of an intent reading, when the intent step did its own (model) reading of it. */
function fromIntent(result) {
  const intent = result?.intent;
  if (!intent || result.source === 'rules-fallback' || intent.memory_read !== true) return null;
  return { ops: intent.memory_ops || [], actNow: intent.act_now !== false, source: 'intent', usage: null };
}

/**
 * @returns {Promise<{ ops: Array, actNow: boolean, source: 'reader'|'unavailable', usage: object|null, error?: string }>}
 */
async function read({ message, rules = [], selected = '', deps = {}, signal } = {}) {
  const text = String(message || '').trim();
  if (!text || !enabled()) return { ops: [], actNow: true, source: 'unavailable', usage: null };
  const ask = askFn(deps);
  if (!ask) return { ops: [], actNow: true, source: 'unavailable', usage: null, error: 'No model is configured.' };
  try {
    const answer = await ask([{ role: 'system', content: SYSTEM }, { role: 'user', content: `${memoryOps.rulesBlock(rules)}\n\nSELECTED ELEMENT: ${selected || '(none)'}\n\nMESSAGE:\n${text.slice(0, 1500)}` }], { signal });
    const parsed = require('../ai/intentUnderstandingService').parseJson(answer.content);
    if (!parsed) throw new Error('The answer was not a JSON object.');
    return { ops: memoryOps.normalize(parsed.memory_ops), actNow: parsed.act_now !== false, source: 'reader', usage: answer.usage || null };
  } catch (error) {
    if (signal?.aborted) throw error;
    logger.warn(`The message could not be read for lasting rules: ${error.message}`);
    return { ops: [], actNow: true, source: 'unavailable', usage: null, error: error.message };
  }
}

module.exports = { read, fromIntent, setAsk, enabled, SYSTEM };
