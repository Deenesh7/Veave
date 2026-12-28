const express = require('express');
const router = express.Router({ mergeParams: true });
const historyController = require('../controllers/historyController');
const auth = require('../middleware/auth');

router.use(auth.optionalAuth);

// Project Version History Endpoints
router.get('/projects/:id/history', historyController.getVersions);
router.get('/projects/:id/history/:versionId', historyController.getVersionById);
router.post('/projects/:id/history', historyController.createVersion);
router.post('/projects/:id/restore/:versionId', historyController.restoreVersion);
router.delete('/projects/:id/history/:versionId', historyController.deleteVersion);

// Unified project history: every write as one transaction, with undo and redo over it (services/history).
router.get('/projects/:id/transactions', historyController.listTransactions);
router.get('/projects/:id/transactions/status', historyController.historyStatus);
router.post('/projects/:id/undo', historyController.undo);
router.post('/projects/:id/redo', historyController.redo);

module.exports = router;
