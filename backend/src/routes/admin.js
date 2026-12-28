const express = require('express');
const multer = require('multer');
const auth = require('../middleware/auth');
const { requireAdmin, requireRootAdmin, requireStepUp, requireFullAdmin } = require('../middleware/admin');
const { adminLimiter, adminSensitiveLimiter } = require('../middleware/rateLimiter');
const c = require('../controllers/adminController');
const { LIMITS } = require('../services/admin/adminTemplateService');
const { ValidationError } = require('../utils/errors');

const router = express.Router();

// Every admin route: signed in, then ADMIN (read from the database record), then rate limited.
router.use(auth, requireAdmin, adminLimiter);

const memory = multer({ storage: multer.memoryStorage(), limits: { fileSize: LIMITS.zipBytes, files: 2, fields: 20, fieldSize: 20_000 } });
const zipUpload = (req, res, next) => memory.fields([{ name: 'file', maxCount: 1 }, { name: 'thumbnail', maxCount: 1 }])(req, res, (error) => (error ? next(new ValidationError(error.code === 'LIMIT_FILE_SIZE' ? 'The file is too large.' : `Upload failed: ${error.message}`)) : next()));
const imageUpload = (req, res, next) => multer({ storage: multer.memoryStorage(), limits: { fileSize: LIMITS.imageBytes, files: 1, fields: 5 } }).fields([{ name: 'image', maxCount: 1 }])(req, res, (error) => (error ? next(new ValidationError(error.code === 'LIMIT_FILE_SIZE' ? 'The picture is too large.' : `Upload failed: ${error.message}`)) : next()));

router.get('/me', c.me);
router.get('/dashboard', c.dashboard);
router.get('/analytics', requireFullAdmin, c.analytics);
router.get('/analytics/export', requireFullAdmin, c.analyticsExport);

router.get('/users', c.listUsers);
router.get('/users/:id', c.getUser);
router.get('/users/:id/websites', c.userWebsites);
router.get('/users/:id/activity', c.userActivity);
router.get('/users/:id/credits', c.userCredits);
router.get('/users/:id/notes', c.userNotes);
router.post('/users/:id/notes', adminSensitiveLimiter, c.addUserNote);
router.patch('/users/:id/status', adminSensitiveLimiter, c.setUserStatus);
// A user's plan decides their credits and limits: only the root administrator may change it.
router.patch('/users/:id/plan', adminSensitiveLimiter, requireRootAdmin, c.setUserPlan);
// Roles and administrators: root only, and the root must re-enter their password.
router.patch('/users/:id/role', adminSensitiveLimiter, requireRootAdmin, requireStepUp, c.setUserRole);

router.get('/credits/summary', c.creditSummary);
router.get('/credits/transactions', c.creditTransactions);
router.get('/credits/transactions/export', adminSensitiveLimiter, requireFullAdmin, c.creditExport);
router.post('/credits/adjust', adminSensitiveLimiter, c.creditAdjust);
router.post('/credits/allocate', adminSensitiveLimiter, requireFullAdmin, c.creditAllocate);

// Credits of a single project (a project's own balance is spent before its owner's).
router.get('/projects', c.searchProjects);
router.get('/projects/:id/credits', c.getProjectCredits);
router.post('/projects/:id/credits', adminSensitiveLimiter, c.changeProjectCredits);

router.get('/templates', requireFullAdmin, c.listTemplates);
router.post('/templates', requireFullAdmin, adminSensitiveLimiter, zipUpload, c.uploadTemplate);
router.get('/templates/:id', requireFullAdmin, c.getTemplate);
router.post('/templates/:id/versions', requireFullAdmin, adminSensitiveLimiter, zipUpload, c.replaceTemplate);
router.get('/templates/:id/preview', requireFullAdmin, c.templatePreview);
router.post('/templates/:id/duplicate', requireFullAdmin, adminSensitiveLimiter, c.duplicateTemplate);
router.delete('/templates/:id', requireFullAdmin, adminSensitiveLimiter, c.deleteTemplate);
router.patch('/templates/:id/versions/:version', requireFullAdmin, adminSensitiveLimiter, c.updateTemplate);
router.post('/templates/:id/versions/:version/status', requireFullAdmin, adminSensitiveLimiter, c.setTemplateStatus);
router.post('/templates/:id/versions/:version/images', requireFullAdmin, adminSensitiveLimiter, imageUpload, c.addTemplateImage);
router.get('/templates/:id/versions/:version/images/:key', requireFullAdmin, c.templateImage);
router.delete('/templates/:id/versions/:version/images/:key', requireFullAdmin, adminSensitiveLimiter, c.removeTemplateImage);

router.get('/post-paid', requireFullAdmin, c.postPaidOverview);
router.get('/plans', requireFullAdmin, c.listPlans);
router.get('/plans/transactions', requireFullAdmin, c.planTransactions);
router.get('/plans/:name/users', requireFullAdmin, c.planUsers);
router.put('/plans/:name', adminSensitiveLimiter, requireRootAdmin, c.updatePlan);

router.get('/audit-logs', requireFullAdmin, c.auditLogs);

router.get('/ai-usage/summary', requireFullAdmin, c.aiUsageSummary);
router.get('/ai-usage/users', requireFullAdmin, c.aiUsageUsers);
router.get('/ai-usage/log', requireFullAdmin, c.aiUsageLog);
// Failed jobs: what each cost and why it failed. The root administrator only.
router.get('/ai-usage/failed-jobs', requireRootAdmin, c.aiUsageFailedJobs);
router.get('/users/:id/ai-usage', requireFullAdmin, c.userAiUsage);
// Billing auditability (WP3). The emergency stop pauses every AI call on the platform: root administrators only.
router.get('/billing/reservations', requireFullAdmin, c.billingReservations);
router.get('/billing/unsettled', requireFullAdmin, c.billingUnsettled);
router.get('/billing/platform', requireFullAdmin, c.billingPlatform);
router.get('/billing/models', requireFullAdmin, c.billingModels);
router.put('/billing/emergency-stop', adminSensitiveLimiter, requireRootAdmin, requireStepUp, c.setEmergencyStop);

router.get('/notifications', c.notifications);
router.get('/notifications/unread-count', c.unreadCount);
router.post('/notifications/read', c.markRead);

router.get('/admins', requireRootAdmin, c.listAdmins);
router.post('/admins', adminSensitiveLimiter, requireRootAdmin, requireStepUp, c.addAdmin);
router.delete('/admins/:id', adminSensitiveLimiter, requireRootAdmin, requireStepUp, c.removeAdmin);
router.patch('/admins/:id/type', adminSensitiveLimiter, requireRootAdmin, requireStepUp, c.setAdminType);

router.get('/settings', requireFullAdmin, c.getSettings);
router.put('/settings/:group', adminSensitiveLimiter, requireRootAdmin, c.updateSettings);

module.exports = router;
