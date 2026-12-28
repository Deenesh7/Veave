const express = require('express');
const multer  = require('multer');
const router  = express.Router();

const promptController = require('../controllers/promptController');
const auth = require('../middleware/auth');
const { aiLimiter } = require('../middleware/rateLimiter');

/**
 * VEAVE Prompt Engine routes.
 *
 * All routes use optionalAuth; persistence & listing are user-scoped. The AI endpoints need an account,
 * are rate-limited and billed (WP3).
 */

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 } // 5 MB
});

router.use(auth.optionalAuth);

router.get('/config/providers', promptController.providers);

// The AI endpoints call a paid model: an account is required and they are billed like every other AI request (WP3).
const { billedHandler } = require('../services/billing/billedRequest');
const requireAccount = (req, res, next) => (req.user ? next() : res.status(401).json({ success: false, error: 'Log in to use AI features.', code: 'LOGIN_REQUIRED' }));
router.post('/generate', aiLimiter, requireAccount, upload.single('referenceImage'), billedHandler('prompt-engine', promptController.generate));
router.post('/preview',  aiLimiter, requireAccount, upload.single('referenceImage'), billedHandler('prompt-engine', promptController.preview));

router.get('/',          promptController.list);
router.get('/:id',       promptController.getOne);
router.delete('/:id',    promptController.remove);

module.exports = router;
