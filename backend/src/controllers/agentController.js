const agentService = require('../services/agent/agentService');
const { runDualAgent } = require('../services/agent/dualAgentService');
const { submitDecision } = require('../services/agent/planApproval');
const logger = require('../utils/logger');

// Store abort controllers for stopping generation
const activeGenerations = new Map();

/**
 * Credits are checked (and the request claimed) BEFORE the event stream opens, so a refusal is a normal HTTP answer: 401 not signed
 * in, 403 not enough credits, 409 the same request again / another AI request still running. See services/billing/aiRequestBilling.
 */
async function beginBilled(req, res, kind) {
  const billing = require('../services/billing/aiRequestBilling');
  try {
    return await billing.begin({ userId: req.user ? req.user.id : null, projectId: req.params.projectId, kind, idempotencyKey: billing.keyFrom(req) });
  } catch (error) {
    const status = error.statusCode && error.statusCode < 500 ? error.statusCode : 500;
    res.status(status).json({ success: false, code: error.code, error: error.message });
    return null;
  }
}

exports.sendMessage = async (req, res, next) => {
  const { projectId } = req.params;
  const { message, imageBase64, selectedElement } = req.body;
  const userId = req.user ? req.user.id : null;
  if (!message || !String(message).trim()) {
    return res.status(400).json({ success: false, error: 'message is required' });
  }
  const billed = await beginBilled(req, res, 'agent-chat');
  if (!billed) return undefined;
  const generationId = `${userId || 'guest'}-${projectId}-${Date.now()}`;

  // Use AbortController for cancelation
  const abortController = new AbortController();
  activeGenerations.set(generationId, abortController);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  res.on('close', () => {
    logger.info(`Client disconnected during generation ${generationId}`);
    abortController.abort();
    activeGenerations.delete(generationId);
  });

  try {
    // We send an initial event to let the client know we're starting
    res.write(`data: ${JSON.stringify({ type: 'status', message: 'started', generationId })}\n\n`);

    const onChunk = (chunk) => {
      if (abortController.signal.aborted) {
        return;
      }
      res.write(`data: ${JSON.stringify({ type: 'chunk', content: chunk })}\n\n`);
    };

    const { result, credits } = await billed.run(() => agentService.processStreamingMessage(userId, projectId, message, imageBase64, onChunk, abortController.signal, selectedElement, (text) => { if (!abortController.signal.aborted && !res.writableEnded) res.write(`data: ${JSON.stringify({ type: 'status', message: text, research: true })}\n\n`); }));

    if (!abortController.signal.aborted) {
      res.write(`data: ${JSON.stringify({ type: 'complete', result, creditsCharged: credits })}\n\n`);
    }
  } catch (error) {
    logger.error(`Error in agent generation: ${error.message}`);
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ type: 'error', error: error.message })}\n\n`);
    }
  } finally {
    activeGenerations.delete(generationId);
    if (!res.writableEnded) {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }
};

exports.stopGeneration = async (req, res, next) => {
  try {
    const { generationId } = req.body;
    if (generationId && activeGenerations.has(generationId)) {
      activeGenerations.get(generationId).abort();
      activeGenerations.delete(generationId);
      res.status(200).json({ success: true, message: 'Generation stopped' });
    } else {
      res.status(404).json({ success: false, error: 'Generation not found or already completed' });
    }
  } catch (error) {
    next(error);
  }
};

exports.planAndBuild = async (req, res) => {
  const { projectId } = req.params;
  const { message, sourceUrl, maxRoutes } = req.body || {};
  const userId = req.user ? req.user.id : null;
  if (!message || !String(message).trim()) {
    return res.status(400).json({ success: false, error: 'message is required' });
  }
  const billed = await beginBilled(req, res, 'plan-build');
  if (!billed) return undefined;
  const generationId = `${userId || 'guest'}-${projectId}-${Date.now()}`;
  const abortController = new AbortController();
  activeGenerations.set(generationId, abortController);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  res.on('close', () => {
    abortController.abort();
    activeGenerations.delete(generationId);
  });

  const send = (payload) => {
    if (!abortController.signal.aborted && !res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  try {
    send({ type: 'status', message: 'started', generationId });
    // A plan the user cancels changed nothing: it is closed without a charge, like a failed request.
    const { result, credits } = await billed.run(async () => {
      const outcome = await runDualAgent({
        runId: generationId, userId, projectId, request: message, sourceUrl, maxRoutes,
        signal: abortController.signal, onEvent: send
      });
      if (outcome.cancelled) throw Object.assign(new Error(outcome.message || 'Cancelled'), { cancelledOutcome: outcome });
      return outcome;
    }).catch((error) => {
      if (error.cancelledOutcome) return { result: error.cancelledOutcome, credits: 0 };
      throw error;
    });
    if (!result.cancelled) send({ type: 'complete', result, creditsCharged: credits });
  } catch (error) {
    logger.error(`Error in plan-and-build: ${error.message}`);
    send({ type: 'error', error: error.message });
  } finally {
    activeGenerations.delete(generationId);
    if (!res.writableEnded) {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }
};


exports.decidePlan = (req, res) => {
  const { projectId, runId } = req.params;
  const { decision } = req.body || {};
  if (!['approve', 'cancel'].includes(decision)) {
    return res.status(400).json({ success: false, error: 'decision must be "approve" or "cancel"' });
  }
  const userId = req.user ? req.user.id : null;
  const outcome = submitDecision(runId, decision, { userId, projectId });
  if (outcome === 'forbidden') return res.status(403).json({ success: false, error: 'Not allowed' });
  if (outcome === 'not_found') return res.status(404).json({ success: false, error: 'No plan is waiting for approval' });
  return res.status(200).json({ success: true, decision });
};
