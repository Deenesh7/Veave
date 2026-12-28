
const express = require('express');
const { aiLimiter } = require('../middleware/rateLimiter');
const router = express.Router();
const projectController = require('../controllers/projectController');
const auth = require('../middleware/auth');
const previewController = require('../controllers/previewController');

// Allow optionalAuth on project routes so workspace, editor, and guest creations can be opened & edited seamlessly
router.use(auth.optionalAuth);

router.get('/', projectController.getProjects);
router.post('/', projectController.createProject);
router.get('/shared-with-me', projectController.getSharedProjects);
router.get('/:id', projectController.getProject);
router.get('/:id/revision', projectController.getProjectRevision);
router.patch('/:id', projectController.updateProject);
router.delete('/:id', projectController.deleteProject);

// Project card menu actions. Every one resolves access from the authenticated user and the stored project.
const requireLogin = (req, res, next) => (req.user
  ? next()
  : res.status(401).json({ success: false, error: { message: 'Log in to manage projects.', statusCode: 401 } }));
router.get('/:id/info', requireLogin, projectController.getProjectInfo);
router.post('/:id/duplicate', requireLogin, projectController.duplicateProject);
router.post('/:id/transfer', requireLogin, projectController.transferProject);

router.get('/:id/preview', previewController.getPrecompiledPreview);
// The website assistant inside the studio preview of a draft (the public one answers published sites only): edit + AI access needed.
// It calls a paid model, so it is billed like every other AI request (WP3): rate limit, credits held first, charged for real usage.
router.post('/:id/assistant-preview', requireLogin, aiLimiter, require('../services/billing/billedRequest').billedHandler('assistant-preview', async (req, res, next) => {
  try {
    const answer = await require('../services/siteAi/siteAiService').askPreview({ projectId: req.params.id, user: req.user, question: req.body?.question, topic: req.body?.topic });
    res.set('Cache-Control', 'no-store').json({ success: true, answer });
  } catch (error) { next(error); }
}, { projectIdOf: (req) => req.params.id }));
router.get('/:id/files', projectController.getProjectFiles);
router.patch('/:id/files', projectController.updateProjectFile);
router.post('/:id/visual-edits', projectController.resolveVisualEdits);
router.get('/:id/theme', projectController.getProjectTheme);
router.post('/:id/theme', projectController.applyProjectTheme);
router.get('/:id/source', projectController.getProjectSource);
router.get('/:id/export', projectController.exportProject);

// Lasting rules of a project ("never change the logo"): seen by everybody who can open it, changed by its editors.
const decisions = require('../controllers/decisionController');
router.get('/:id/rules', requireLogin, decisions.list);
router.patch('/:id/rules/:ruleId', requireLogin, decisions.edit);
router.delete('/:id/rules/:ruleId', requireLogin, decisions.revoke);

// Project sharing (project admins only; enforced in the service layer). Accounts only: guests cannot share.
const collaboration = require('../controllers/collaborationController');
const requireAccount = (req, res, next) => (req.user
  ? next()
  : res.status(401).json({ success: false, error: { message: 'Log in to manage project sharing.', statusCode: 401 } }));
router.get('/:id/shares', requireAccount, collaboration.listShares);
router.post('/:id/shares', requireAccount, collaboration.shareProject);
router.patch('/:id/shares/:shareId', requireAccount, collaboration.updateShare);
router.get('/:id/member-access', requireAccount, collaboration.listMemberAccess);
router.put('/:id/member-access/:userId', requireAccount, collaboration.setMemberAccess);
router.delete('/:id/shares/:shareId', requireAccount, collaboration.unshareProject);

module.exports = router;
