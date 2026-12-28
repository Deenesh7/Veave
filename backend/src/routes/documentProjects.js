const express = require('express');
const multer = require('multer');
const auth = require('../middleware/auth');
const { aiLimiter, uploadLimiter } = require('../middleware/rateLimiter');
const controller = require('../controllers/documentProjectController');

// A PDF or PowerPoint file is held in memory only long enough to be validated and stored (the limit is DOCUMENT_MAX_BYTES, 60 MB by default).
const LIMIT = Number.parseInt(process.env.DOCUMENT_MAX_BYTES, 10) || 60 * 1024 * 1024;
const documentUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: LIMIT, files: 1 } });
const singleDocument = (req, res, next) => documentUpload.single('document')(req, res, (error) => {
  if (!error) return next();
  const tooBig = error.code === 'LIMIT_FILE_SIZE';
  return res.status(tooBig ? 413 : 400).json({ success: false, error: { message: tooBig ? `The file is too large (the limit is ${Math.round(LIMIT / 1048576)} MB).` : 'The upload could not be read.', statusCode: tooBig ? 413 : 400 } });
});

const router = express.Router();
router.use(auth.optionalAuth, (req, res, next) => (req.user
  ? next()
  : res.status(401).json({ success: false, error: { message: 'Log in to use PDF to Website.', statusCode: 401, code: 'LOGIN_REQUIRED' } })));

router.post('/', controller.create);
router.get('/', controller.list);
router.get('/:id', controller.get);
router.patch('/:id', controller.update);
router.delete('/:id', controller.remove);

router.post('/:id/documents', uploadLimiter, singleDocument, controller.addDocument);
router.delete('/:id/documents/:docId', controller.removeDocument);
router.post('/:id/documents/:docId/retry', controller.retryDocument);
router.post('/:id/documents/:docId/cancel', controller.cancelDocument);
router.get('/:id/documents/:docId/assets/:key', controller.asset);
router.get('/:id/content', controller.content);

router.post('/:id/process', aiLimiter, controller.process);
router.post('/:id/cancel', controller.cancel);
router.put('/:id/plan', controller.updatePlan);
router.post('/:id/plan/regenerate', aiLimiter, controller.regenerate);
// Placing the remaining pictures calls the AI inside the request: billed like every other AI request (WP3). Processing and plan
// regeneration hold their credits in the service (they run in the background); generating creates a billed website job.
router.post('/:id/plan/place-pictures', aiLimiter, require('../services/billing/billedRequest').billedHandler('document-processing', controller.placePictures));
router.post('/:id/instructions', aiLimiter, controller.addInstructions);
router.post('/:id/approve', controller.approve);
router.post('/:id/generate', aiLimiter, controller.generate);
router.post('/:id/generation/cancel', controller.cancelGeneration);

module.exports = router;
