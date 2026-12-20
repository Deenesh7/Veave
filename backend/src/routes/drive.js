const express = require('express');
const rateLimit = require('express-rate-limit');
const auth = require('../middleware/auth');
const controller = require('../controllers/driveController');

const router = express.Router();
const limiter = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false, message: { success: false, error: { message: 'Too many Google Drive requests. Wait a moment.', statusCode: 429 } } });

// Google's redirect carries no login: the signed state identifies the user.
router.get('/callback', controller.callback);

router.use(auth, limiter);
router.get('/status', controller.status);
router.post('/connect', controller.connect);
router.post('/disconnect', controller.disconnect);
router.patch('/settings', controller.settings);
router.post('/check-links', controller.checkLinks);
router.post('/preview-link', controller.previewLink);
router.get('/link-thumbnail/:fileId', controller.linkThumbnail);
router.get('/browse', controller.browse);
router.get('/files/:fileId/thumbnail', controller.thumbnail);
router.get('/files/:fileId/preview', controller.preview);

module.exports = router;
