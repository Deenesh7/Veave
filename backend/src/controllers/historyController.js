const ProjectVersion = require('../models/ProjectVersion');
const Project = require('../models/Project');
const projectService = require('../services/project/projectService');
const { NotFoundError, AppError } = require('../utils/errors');
const history = require('../services/history/projectHistory');
const { createVersion: createNumberedVersion } = require('../services/history/versionNumbers');
const projectAccess = require('../services/collaboration/projectAccess');
const logger = require('../utils/logger');
const { hydrateFiles } = require('../services/storage/s3BlobStorage');

exports.getVersions = async (req, res, next) => {
  try {
    await projectAccess.requireProjectAccess(req.params.id, req.user, 'viewer');
    const query = { projectId: req.params.id };

    let versions = await ProjectVersion.find(query)
      .sort({ version: -1 })
      .select('-files.content'); // Exclude file content for listing to save bandwidth; paths are kept

    // If no versions exist yet, auto-seed v1 from current project files
    if (versions.length === 0) {
      const project = await Project.findById(req.params.id);
      if (project && project.files && project.files.length > 0) {
        try {
          const v1 = new ProjectVersion({
            projectId: project._id,
            userId: project.userId || null,
            version: 1,
            label: 'Initial Version',
            files: project.files,
            dependencies: project.dependencies || ['react', 'react-dom']
          });
          await v1.save();
          versions = [
            {
              _id: v1._id,
              projectId: v1.projectId,
              version: 1,
              label: v1.label,
              files: v1.files.map(f => ({ path: f.path, language: f.language })),
              dependencies: v1.dependencies,
              createdAt: v1.createdAt,
              updatedAt: v1.updatedAt
            }
          ];
        } catch (seedErr) {
          logger.error(`Failed to auto-seed v1 for project ${req.params.id}: ${seedErr.message}`);
        }
      }
    }

    res.status(200).json({ success: true, data: versions });
  } catch (error) {
    next(error);
  }
};

exports.getVersionById = async (req, res, next) => {
  try {
    await projectAccess.requireProjectAccess(req.params.id, req.user, 'viewer');
    const query = { _id: req.params.versionId, projectId: req.params.id };

    const version = await ProjectVersion.findOne(query);
    if (!version) throw new NotFoundError('Version');
    version.files = await hydrateFiles(version.files);

    res.status(200).json({ success: true, data: version });
  } catch (error) {
    next(error);
  }
};

/** The revision a request says it was based on (body `expectedRevision` / `baseRevision`, or the X-Base-Revision header), or null. */
const statedRevision = (req) => {
  const raw = req.body?.expectedRevision ?? req.body?.baseRevision ?? req.headers['x-base-revision'];
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
};
const idempotencyKeyOf = (req) => req.headers['idempotency-key'] ?? req.body?.idempotencyKey ?? null;
const requireRevision = (req) => {
  const revision = statedRevision(req);
  if (revision === null) throw new AppError('Reload this project first: the request did not say which version of the project it was based on.', 428);
  return revision;
};

exports.createVersion = async (req, res, next) => {
  try {
    const userId = req.user ? req.user.id : null;
    await projectAccess.requireProjectAccess(req.params.id, req.user, 'editor');
    let project = await Project.findById(req.params.id);
    if (!project) throw new NotFoundError('Project');

    // Files sent with the snapshot are saved first, as a normal recorded save checked against the revision they were based on.
    if (Array.isArray(req.body.files) && req.body.files.length > 0) {
      const written = await history.commitProjectChange({
        projectId: project._id, userId, kind: 'manual_save', label: req.body.label ? `Saved before snapshot "${String(req.body.label).slice(0, 80)}"` : 'Saved with a snapshot',
        source: 'history.createVersion', baseRevision: requireRevision(req), files: req.body.files, idempotencyKey: idempotencyKeyOf(req)
      });
      project = written.project;
      if (!written.unchanged) await projectService._syncFiles(project);
    }

    const version = await createNumberedVersion({ projectId: project._id, userId: userId || null, label: req.body.label || null, prefix: 'Manual Snapshot', files: project.files, dependencies: project.dependencies });
    version.files = await hydrateFiles(version.files);
    res.status(201).json({ success: true, data: version });
  } catch (error) {
    next(error);
  }
};

/**
 * Restores a saved version. The request must name the revision the user was looking at: a project changed since (by another tab, a
 * collaborator or a job) is never overwritten, the restore is refused with PROJECT_CONFLICT. The restore is one transaction of the project
 * history, so it can be undone.
 */
exports.restoreVersion = async (req, res, next) => {
  try {
    await projectAccess.requireProjectAccess(req.params.id, req.user, 'editor');
    const versionQuery = { _id: req.params.versionId, projectId: req.params.id };
    const version = await ProjectVersion.findOne(versionQuery);
    if (!version) throw new NotFoundError('Version');
    const expected = requireRevision(req);
    await require('../services/history/undoRedo').assertNoWritingJob(req.params.id);

    const written = await history.commitProjectChange({
      projectId: req.params.id, userId: req.user ? req.user.id : null, kind: 'restore', label: `Restored ${version.label || `version ${version.version}`}`,
      source: 'history.restoreVersion', baseRevision: expected, files: version.files.map((file) => (file.toObject ? file.toObject() : file)),
      set: { dependencies: version.dependencies, validation: null }, idempotencyKey: idempotencyKeyOf(req), meta: { versionId: String(version._id), version: version.version }
    });
    const project = written.project;
    if (!project) throw new NotFoundError('Project');
    require('../services/search/projectIndexHooks').invalidate(project._id);

    // Sync relational ProjectFile collection so all queries and exports reflect restored version
    await projectService._syncFiles(project);
    project.files = await hydrateFiles(project.files);
    version.files = await hydrateFiles(version.files);

    res.status(200).json({ success: true, data: project, restoredVersion: version, transactionId: written.transaction?.transactionId || null, unchanged: written.unchanged });
  } catch (error) {
    next(error);
  }
};

/* ---------------------- unified history (services/history) ---------------------- */

exports.listTransactions = async (req, res, next) => {
  try {
    await projectAccess.requireProjectAccess(req.params.id, req.user, 'viewer');
    const page = await require('../services/history/undoRedo').list(req.params.id, { limit: req.query.limit, before: req.query.before || null });
    res.status(200).json({ success: true, data: page });
  } catch (error) {
    next(error);
  }
};

exports.historyStatus = async (req, res, next) => {
  try {
    await projectAccess.requireProjectAccess(req.params.id, req.user, 'viewer');
    res.status(200).json({ success: true, data: await require('../services/history/undoRedo').status(req.params.id) });
  } catch (error) {
    next(error);
  }
};

const stepHandler = (direction) => async (req, res, next) => {
  try {
    await projectAccess.requireProjectAccess(req.params.id, req.user, 'editor');
    const undoRedo = require('../services/history/undoRedo');
    const result = await undoRedo.step({
      projectId: req.params.id, userId: req.user ? req.user.id : null, direction, expectedRevision: requireRevision(req),
      idempotencyKey: idempotencyKeyOf(req), source: `history.${direction}`,
      // An undo may name one change to take back (later changes are kept, or the undo is refused); otherwise the newest change.
      undoTarget: direction !== 'undo' ? {}
        : req.body?.transactionId ? { transactionId: String(req.body.transactionId) }
          : Number.isInteger(Number(req.body?.changeRevision)) && req.body?.changeRevision !== null && req.body?.changeRevision !== '' ? { resultRevision: Number(req.body.changeRevision) } : {}
    });
    res.status(200).json({
      success: true, direction, replayed: result.replayed, transactionId: result.transaction?.transactionId || null, reversed: result.reversed,
      project: await projectService.toEditorView(result.project), status: await undoRedo.status(req.params.id)
    });
  } catch (error) {
    next(error);
  }
};
exports.undo = stepHandler('undo');
exports.redo = stepHandler('redo');

exports.deleteVersion = async (req, res, next) => {
  try {
    await projectAccess.requireProjectAccess(req.params.id, req.user, 'editor');
    const query = { _id: req.params.versionId, projectId: req.params.id };

    const deleted = await ProjectVersion.findOneAndDelete(query);
    if (!deleted) throw new NotFoundError('Version');

    res.status(200).json({ success: true, message: 'Version snapshot deleted' });
  } catch (error) {
    next(error);
  }
};
