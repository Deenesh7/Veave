const express = require('express');
const router = express.Router();
const aiCreationController = require('../controllers/aiCreationController');
const auth = require('../middleware/auth');
const { aiLimiter } = require('../middleware/rateLimiter');
// Paid AI work runs as a billed operation (WP3): signed in, per-account rate limit, credits held before any provider call.
const { billedHandler } = require('../services/billing/billedRequest');

const multer = require('multer');
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }
});

// Allow optionalAuth so guest/unauthenticated users can test creation
router.use(auth.optionalAuth);

// Anything that creates a project needs an account: ownerless projects bypass plan limits and cannot be published.
const requireAccount = (req, res, next) => {
  if (req.user) return next();
  return res.status(401).json({ success: false, error: 'Log in to create a project.', code: 'LOGIN_REQUIRED' });
};

// OpenAI Whisper Voice Message Transcription
router.post('/whisper', aiLimiter, upload.single('audio'), aiCreationController.transcribeVoice);
router.post('/transcribe', aiLimiter, upload.single('audio'), aiCreationController.transcribeVoice);

router.post('/enhance-prompt', aiLimiter, requireAccount, billedHandler('enhance-prompt', aiCreationController.enhancePrompt));
router.post('/generate', aiLimiter, requireAccount, billedHandler('generate', aiCreationController.generateDesign));
router.post('/stream-generate', aiLimiter, requireAccount, billedHandler('stream-generate', aiCreationController.streamGenerateDesign));
router.post('/modify', aiLimiter, aiCreationController.modifyDesign);
router.post('/screenshot', aiLimiter, requireAccount, billedHandler('screenshot', aiCreationController.recreateScreenshot));
router.post('/recreate-screenshot', aiLimiter, requireAccount, billedHandler('screenshot', aiCreationController.recreateScreenshot));
router.post('/github-import', aiLimiter, requireAccount, billedHandler('github-import', aiCreationController.importGitHub));
router.post('/figma-import', aiLimiter, requireAccount, billedHandler('figma-import', aiCreationController.importFigma));
// The slide deck is built without any AI call (static), so it is free and not billed.
router.post('/slide-deck', aiLimiter, requireAccount, aiCreationController.generateSlideDeck);

// Persistent Background Generation Job Endpoints
router.post('/jobs/start', aiLimiter, requireAccount, aiCreationController.startJob);
router.get('/jobs/active', aiCreationController.getActiveJob);
router.get('/jobs/:jobId', aiCreationController.getJobStatus);
router.post('/jobs/:jobId/plan/scrape', aiCreationController.scrapeMorePlanPages);
router.post('/jobs/:jobId/decision', aiCreationController.decidePlan);
router.post('/jobs/:jobId/cancel', aiCreationController.cancelJob);
router.get('/jobs/:jobId/visual-review', aiCreationController.getVisualReview);
router.get('/jobs/:jobId/visual-review/shots/:shotId/:side', aiCreationController.getVisualReviewShot);
router.post('/jobs/:jobId/visual-review/approve', requireAccount, aiCreationController.approveVisualReview);
router.post('/jobs/:jobId/visual-review/discard', requireAccount, aiCreationController.discardVisualReview);
router.get('/projects/:projectId/clone-progress', aiCreationController.getCloneProgress);
router.get('/jobs/:jobId/images/:imageId/preview', aiCreationController.previewReviewImage);
router.post('/jobs/:jobId/images/decision', aiCreationController.decideImages);
router.post('/jobs/:jobId/images/upload', aiLimiter, upload.single('image'), aiCreationController.uploadReviewImage);

// Stateful Conversation & Generation History Endpoints
router.get('/conversations/:id', aiCreationController.getConversation);
router.post('/conversations/:id/rollback/:generationId', aiCreationController.rollbackGeneration);
router.post('/conversations/:id/undo', aiCreationController.undoLastGeneration);
router.post('/conversations/:id/redo', aiCreationController.redoGeneration);

module.exports = router;

