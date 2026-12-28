/**
 * One paid AI request made inside an HTTP call (WP3): the account must be signed in, may start at most AI_OPERATION_PER_MINUTE requests of
 * this kind per minute (shared by all app instances), and the request runs as a billed operation (billingService.runBilled): credits held
 * before any provider call, charged for what was really used on success, returned on failure. An Idempotency-Key header makes a retried
 * request a 409 instead of a second run.
 */
const crypto = require('node:crypto');
const billing = require('./billingService');
const spendGuard = require('./spendGuard');
const { operationSettings } = require('../../config/billingConfig');
const { AuthError } = require('../../utils/errors');
const aiContext = require('../../utils/aiContext');

const cleanKey = (value) => String(value || '').replace(/[^\w.:-]/g, '').slice(0, 64);

/** Runs fn(meter) as a billed `operation` for req.user. Returns { result, billing }. */
async function billedRequest(req, operation, fn, { projectId = null, chargeIf = null, credits = null, pricing = 'tokens' } = {}) {
  if (!req.user?._id) throw new AuthError('Log in to use AI features.');
  const op = operationSettings(operation);
  const userId = req.user._id;
  if (!(await spendGuard.takeRate(userId, operation))) {
    throw new spendGuard.SpendLimitError('Too many AI requests of this kind in the last minute. Please wait a moment and try again.', 'AI_RATE_LIMIT');
  }
  const key = cleanKey(req.get?.('Idempotency-Key')) || crypto.randomUUID();
  const ref = `op:${operation}:${userId}:${key}`;
  return billing.runBilled(
    { ref, userId, projectId, operation, credits: credits || billing.estimateCredits(op.tokens), pricing, budget: op.budget, chargeIf },
    (meter) => aiContext.run({ billingCategory: operation }, () => fn(meter))
  );
}

/**
 * Express wrapper: runs an existing handler as a billed `operation`. The handler still sends its own response. It counts as failed (credits
 * returned) when it passes an error to next() or answers with a status of 400 or more; it can set res.locals.billingDegraded = true when the
 * user got a fallback instead of the AI result (credits returned too). Refusals before the work starts (not signed in, rate limit, too few
 * credits, spend limits) go to the error handler with their own status.
 */
function billedHandler(operation, handler, { projectIdOf = null } = {}) {
  return async (req, res, next) => {
    // A JSON answer is held back until the credits are settled or returned, so the client always sees its final balance (a streamed
    // answer cannot wait: it is settled right after it ends).
    const sendJson = res.json.bind(res);
    let deferred = null;
    res.json = (body) => { deferred = { body }; return res; };
    const flush = () => { res.json = sendJson; if (deferred && !res.headersSent) sendJson(deferred.body); deferred = null; };
    try {
      await billedRequest(req, operation, async () => {
        let forwarded = null;
        await handler(req, res, (error) => { forwarded = error || null; });
        if (forwarded) throw forwarded;
        if (res.statusCode >= 400) throw Object.assign(new Error(`answered with status ${res.statusCode}`), { answered: true });
        return { degraded: Boolean(res.locals?.billingDegraded) };
      }, { chargeIf: (result) => !result.degraded, projectId: projectIdOf ? projectIdOf(req) : null });
      flush();
    } catch (error) {
      if (deferred || error.answered || res.headersSent) { flush(); return; }
      res.json = sendJson;
      next(error);
    }
  };
}

module.exports = { billedRequest, billedHandler };
