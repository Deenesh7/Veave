/**
 * The context stage of a project edit job: builds the packet, keeps its record and compares the estimate with what the provider counted.
 * It must never break an edit: a failure is logged and the job goes on with the prompt it had before.
 */
const orchestrator = require('./contextOrchestrator');
const contextPacket = require('./contextPacket');
const tokenBudget = require('./tokenBudget');
const logger = require('../../utils/logger');

const NOTHING = { packet: null, promptContext: null, trace: null, measure() {}, learn() {} };
const RULES_TOKENS = 2500; // the fixed instructions of the edit prompt

function prepare({ jobId, prompt, reading, selection, targetFiles, files, selectedElement, conversation, route, model, sourceContext = '', revision = null, decisions = [], memoryContext = '', project = null, evidence = null }) {
  const mode = orchestrator.mode();
  if (mode === 'off') return NOTHING;
  try {
    const editor = require('../ai/incrementalEditor');
    const packet = orchestrator.build({
      prompt, reading, selection: selection || {}, targetFiles, files: files.map(editor.normalizeFile).filter(Boolean), resolveImport: editor.resolveImportPath, selectedElement, conversation, route, model, revision, decisions, project, evidence,
      maxOutput: Number.parseInt(process.env.OPENROUTER_INCREMENTAL_MAX_TOKENS, 10) || 12000, fixedTokens: RULES_TOKENS + tokenBudget.estimate(`${sourceContext}\n${memoryContext}`, { kind: 'prose', model })
    });
    const valid = packet.problems.length === 0;
    const trace = { ...contextPacket.traceOf(packet), mode, used: mode === 'on' && valid };
    const { budget } = packet;
    logger.info(`Job ${jobId} context packet (${mode}): ${packet.files.length} file(s) of ${packet.metrics.filesInProject}, ~${budget.used} tokens (target ${budget.byRole.target}, dependencies ${budget.byRole.dependency}, related ${budget.byRole.related}), allowance ${budget.allowance} for a ${budget.size} task${valid ? '' : `; not usable: ${packet.problems.slice(0, 3).join('; ')}`}`);
    let promptEstimate = 0;
    return {
      packet, trace, promptContext: trace.used ? orchestrator.promptContext(packet) : null,
      /** The whole prompt that is really sent, estimated the same way. */
      measure(messages) {
        promptEstimate = messages.reduce((sum, message) => sum + tokenBudget.estimate(typeof message.content === 'string' ? message.content : JSON.stringify(message.content), { model }), 0);
        trace.promptTokens = { estimated: promptEstimate, actual: null };
      },
      /** Called with the answer to exactly that prompt. */
      learn(completion) {
        try {
          const actual = Number(completion?.usage?.prompt_tokens ?? completion?.usage?.promptTokens) || 0;
          if (!actual || !trace.promptTokens) return;
          trace.promptTokens.actual = actual;
          tokenBudget.learn(model, promptEstimate, actual);
        } catch { /* a measurement never fails an edit */ }
      }
    };
  } catch (error) {
    logger.warn(`Job ${jobId}: the context packet could not be built (${error.message}); the edit goes on without it.`);
    return NOTHING;
  }
}

module.exports = { prepare };
