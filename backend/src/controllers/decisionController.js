const { requireProjectAccess } = require('../services/collaboration/projectAccess');
const decisionMemory = require('../services/context/decisionMemory');

const wrap = (level, fn) => async (req, res, next) => {
  try {
    await requireProjectAccess(req.params.id, req.user, level);
    res.status(200).json({ success: true, data: await fn(req) });
  } catch (error) {
    next(error);
  }
};
const target = (req) => ({ projectId: req.params.id, id: req.params.ruleId, userId: req.user.id || req.user._id });

exports.list = wrap('viewer', (req) => decisionMemory.list(req.params.id));
exports.edit = wrap('editor', (req) => decisionMemory.edit({ ...target(req), text: req.body?.text, polarity: req.body?.polarity }));
exports.revoke = wrap('editor', (req) => decisionMemory.revoke(target(req)));
