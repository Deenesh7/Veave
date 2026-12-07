const service = require('../services/documentProjects/documentProjectService');

const send = (res, body, status = 200) => res.status(status).json({ success: true, ...body });
const wrap = (handler) => async (req, res, next) => { try { await handler(req, res); } catch (error) { next(error); } };

exports.create = wrap(async (req, res) => send(res, { project: await service.create(req.user, req.body || {}) }, 201));
exports.list = wrap(async (req, res) => send(res, { projects: await service.list(req.user) }));
exports.get = wrap(async (req, res) => { res.set('Cache-Control', 'no-store'); send(res, { project: await service.get(req.user, req.params.id) }); });
exports.update = wrap(async (req, res) => send(res, { project: await service.update(req.user, req.params.id, req.body || {}) }));
exports.remove = wrap(async (req, res) => send(res, await service.remove(req.user, req.params.id)));

exports.addDocument = wrap(async (req, res) => {
  const result = await service.addDocument(req.user, req.params.id, { buffer: req.file?.buffer, name: req.file?.originalname });
  send(res, result, result.reused ? 200 : 202);
});
exports.removeDocument = wrap(async (req, res) => send(res, { project: await service.removeDocument(req.user, req.params.id, req.params.docId) }));
exports.retryDocument = wrap(async (req, res) => send(res, { project: await service.retryDocument(req.user, req.params.id, req.params.docId) }, 202));
exports.cancelDocument = wrap(async (req, res) => send(res, { project: await service.cancelDocument(req.user, req.params.id, req.params.docId) }));
exports.asset = wrap(async (req, res) => {
  const file = await service.assetOf(req.user, req.params.id, req.params.docId, req.params.key);
  res.set({ 'Content-Type': file.mime, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", ...(req.params.key === 'original' ? { 'Content-Disposition': `inline; filename="${encodeURIComponent(file.name)}"` } : {}) });
  res.send(file.buffer);
});

exports.content = wrap(async (req, res) => { res.set('Cache-Control', 'no-store'); send(res, { content: await service.content(req.user, req.params.id) }); });

exports.process = wrap(async (req, res) => send(res, { project: await service.process(req.user, req.params.id, {}) }, 202));
exports.regenerate = wrap(async (req, res) => send(res, { project: await service.regeneratePlan(req.user, req.params.id, { feedback: req.body?.feedback }) }, 202));
exports.cancel = wrap(async (req, res) => send(res, { project: await service.cancel(req.user, req.params.id) }));
exports.updatePlan = wrap(async (req, res) => send(res, { project: await service.updatePlan(req.user, req.params.id, { plan: req.body?.plan, baseRevision: req.body?.baseRevision, summary: req.body?.summary }) }));
exports.addInstructions = wrap(async (req, res) => send(res, { project: await service.addInstructions(req.user, req.params.id, { text: req.body?.text, apply: req.body?.apply === true }) }, req.body?.apply === true ? 202 : 200));
exports.approve = wrap(async (req, res) => send(res, { project: await service.approve(req.user, req.params.id, { revision: req.body?.revision }) }));
exports.placePictures = wrap(async (req, res) => send(res, { project: await service.placeRemainingPictures(req.user, req.params.id) }));
exports.generate = wrap(async (req, res) => send(res, { project: await service.generate(req.user, req.params.id) }, 202));
exports.cancelGeneration = wrap(async (req, res) => send(res, { project: await service.cancelGeneration(req.user, req.params.id) }));
