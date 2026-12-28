const Project = require('../../models/Project');
const ProjectFile = require('../../models/ProjectFile');
const Conversation = require('../../models/Conversation');
const ProjectVersion = require('../../models/ProjectVersion');
const { NotFoundError, ValidationError, ConflictError, AppError } = require('../../utils/errors');
const projectAccess = require('../collaboration/projectAccess');
const logger = require('../../utils/logger');
const { dehydrateFiles, hydrateFiles } = require('../storage/s3BlobStorage');

/**
 * ProjectService
 *
 * Storage model
 * -------------
 * Project.files (embedded)   — the fast path for editor loads
 * ProjectFile (relational)   — one document per file, indexed by
 *                              (projectId, userId, path). This is the
 *                              queryable, exportable source of truth.
 *
 * Every write operation keeps both in sync via _syncFiles().
 */

const base64ByteLength = (content = '') => {
  const padding = content.endsWith('==') ? 2 : content.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((content.length * 3) / 4) - padding);
};

// Fields a client may never set through the generic update endpoint (ownership, concurrency and audit data).
const PROTECTED_FIELDS = ['_id', 'userId', 'revision', 'lastTransactionId', 'lastEditedBy', 'createdAt', 'updatedAt', '__v'];

// What a client may say a file save was, for the project history (anything else is recorded as a manual save).
const CLIENT_HISTORY_KINDS = new Set(['manual_save', 'visual_edit', 'file_create', 'file_delete', 'file_rename', 'asset_upload', 'asset_replace']);
const MISSING_REVISION = 'Reload this project before saving: the save did not say which version it was based on.';

const revisionFilter = (revision) => (revision === 0
  ? { $or: [{ revision: 0 }, { revision: { $exists: false } }] }
  : { revision });

const parseRevision = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
};

function revisionConflict(currentRevision) {
  return new ConflictError(
    'This project was changed by someone else since you opened it. Reload to get the latest version before saving.',
    'PROJECT_CONFLICT',
    { currentRevision }
  );
}

class ProjectService {
  /**
   * Lightweight view of a project for the editor: text files are returned in full, binary assets (images, fonts)
   * are listed with their size but no bytes. They are served on demand by the preview asset route, which keeps the
   * payload small (a 70 MB project becomes ~1 MB) and the editor opening quickly.
   */
  async toEditorView(project) {
    const plain = project.toObject ? project.toObject() : { ...project };
    const raw = plain.files || [];
    const text = await hydrateFiles(raw.filter((file) => file.encoding !== 'base64'));
    let next = 0;
    plain.files = raw.map((file) => (file.encoding === 'base64'
      ? { path: file.path, language: file.language, encoding: 'base64', size: file.blob?.size ?? base64ByteLength(file.content || ''), contentOmitted: true }
      : text[next++]));
    try {
      const doc = await require('../preview/previewService').ensurePrecompiled(plain._id, { light: true });
      plain.previewAssetToken = doc?.token || null;
    } catch (error) {
      logger.warn(`Preview token unavailable for ${plain._id}: ${error.message}`);
      plain.previewAssetToken = null;
    }
    return plain;
  }

  /**
   * A file sent back WITHOUT a `content` property means "unchanged": keep the stored version. Clients that load the
   * lightweight view (or the project list, which also omits contents) save the whole file list, and must never
   * overwrite stored files with nothing.
   */
  async mergeUnchangedFiles(query, incoming) {
    if (!incoming.some((file) => file && typeof file.content !== 'string')) return incoming;
    const stored = await Project.findOne(query).select('files').lean();
    const byPath = new Map((stored?.files || []).map((file) => [file.path, file]));
    return incoming.map((file) => {
      if (file && typeof file.content === 'string') return file;
      const existing = file && byPath.get(file.path);
      if (!existing) throw new ValidationError(`File "${file?.path}" was sent without content and does not exist yet.`);
      return existing;
    });
  }

  async create(userId, data) {
    const storedFiles = await dehydrateFiles(data.files || []);
    const project = new Project({
      userId,
      name: data.name,
      description: data.description || '',
      files: storedFiles,
      dependencies: data.dependencies || ['react', 'react-dom'],
      settings: data.settings || {}
    });
    await project.save();
    await this._syncFiles(project, data.origin);
    project.files = await hydrateFiles(project.files);
    return project;
  }

  async getAll(userId) {
    // A short-lived cache in front of the real query. Any change to any project bumps the namespace (Project model hooks), so a
    // list is never older than the last write; the TTL only bounds staleness across several server processes without Redis.
    return require('../cache/cacheService').remember('projects', `list:${userId ? String(userId) : 'guest'}`, 20, () => this._loadAll(userId));
  }

  async _loadAll(userId) {
    // A logged-in user's list is exactly their own projects (the same set billing counts). A guest owns no projects (creating one
    // needs an account), so a guest's list is empty: listing ownerless projects would hand anyone every legacy project.
    if (!userId) return [];
    const query = { userId, status: 'active' };
    // Dashboard listings only need file metadata for the count. Returning every
    // source body makes large generated projects stall unrelated API requests.
    const projects = await Project.find(query)
      .select('-files.content -files.blob -provenance')
      .sort({ updatedAt: -1 })
      .lean();
    // Cards show who created the project: attach the creator's name (the id is already visible to its owner).
    const ids = [...new Set(projects.map((p) => String(p.createdBy || p.userId || '')).filter(Boolean))];
    if (ids.length) {
      const users = await require('../../models/User').find({ _id: { $in: ids } }).select('name').lean();
      const byId = new Map(users.map((u) => [String(u._id), u.name]));
      for (const project of projects) {
        const name = byId.get(String(project.createdBy || project.userId || ''));
        if (name) project.owner = { id: String(project.createdBy || project.userId), name };
      }
    }
    return projects;
  }

  async getById(id, userId, { lite = false, withAccess = false, minLevel = 'viewer' } = {}) {
    const ctx = await projectAccess.requireProjectAccess(id, userId, minLevel);
    // Only callers that keep working with a Mongoose document (no `withAccess`, not lite) need one; everything else gets a plain
    // object, which skips building a document for megabytes of file content.
    const plainResult = lite || withAccess;
    const project = plainResult ? await Project.findById(id).lean() : await Project.findById(id);
    if (!project) throw new NotFoundError('Project');
    const accessInfo = { level: ctx.level, canEdit: ctx.canEdit, canUseAi: ctx.canUseAi, canManage: ctx.canManage, isOwner: ctx.isOwner };
    if (lite) {
      const view = await this.toEditorView(project);
      return withAccess ? { ...view, access: accessInfo } : view;
    }
    project.files = await hydrateFiles(project.files);
    if (!withAccess) return project;
    return { ...project, access: accessInfo };
  }

  async update(id, userId, data, { lite = false, baseRevision = null, idempotencyKey = null } = {}) {
    const ctx = await projectAccess.requireProjectAccess(id, userId, 'editor');
    // Extract versionLabel before persisting (it's not a Project field)
    const versionLabel = data.versionLabel;
    const persistData = { ...data };
    for (const field of ['versionLabel', 'baseRevision', 'origin', 'historyKind', 'idempotencyKey', 'renames']) delete persistData[field];
    for (const field of PROTECTED_FIELDS) delete persistData[field];
    // Archiving / restoring changes the project's lifecycle: that needs project admin rights.
    if (persistData.status !== undefined && !ctx.canManage) delete persistData.status;

    const query = { _id: id };
    const expected = parseRevision(baseRevision ?? data.baseRevision);
    let project = null;
    let filesWritten = false;
    if (Array.isArray(persistData.files)) {
      // A file save always says which revision it was based on, on every project (a stale tab must never overwrite newer work), and is
      // recorded in the project history together with any other field it sets.
      if (expected === null) throw new AppError(MISSING_REVISION, 428);
      const files = await this.mergeUnchangedFiles({ _id: id }, persistData.files);
      delete persistData.files;
      const kind = CLIENT_HISTORY_KINDS.has(data.historyKind) ? data.historyKind : 'manual_save';
      const result = await require('../history/projectHistory').commitProjectChange({
        projectId: id, userId, kind, label: versionLabel || '', source: 'project.update', baseRevision: expected, files, set: persistData,
        renames: Array.isArray(data.renames) ? data.renames : [], idempotencyKey: idempotencyKey ?? data.idempotencyKey ?? null
      });
      filesWritten = !result.unchanged;
      if (!result.unchanged || !Object.keys(persistData).length) project = result.project;
    }
    if (!project) {
      // A metadata change says which revision it is based on, like a file change (one rule for every write through this route): a stale
      // tab can never overwrite a newer name, description or settings, on a private project either.
      if (expected === null) throw new AppError(MISSING_REVISION, 428);
      if (expected !== null) Object.assign(query, revisionFilter(expected));
      if (userId) persistData.lastEditedBy = userId;
      project = await Project.findOneAndUpdate(query, { $set: persistData }, { new: true });
      if (!project) {
        const current = await Project.findById(id).select('revision').lean();
        if (!current) throw new NotFoundError('Project');
        throw revisionConflict(current.revision || 0);
      }
    }
    if (filesWritten) {
      require('../search/projectIndexHooks').invalidate(project._id); // manual save: cached symbols are stale
      await this._syncFiles(project, data.origin);
      // The transaction above is the history of this save. During a migration (HISTORY_MODE=dual) the legacy automatic snapshot is kept too.
      if (require('../history/projectHistory').settings().mode === 'dual') {
        try {
          await require('../history/versionNumbers').createVersion({ projectId: project._id, userId: userId || project.userId || null, label: versionLabel, prefix: 'Auto-save', files: project.files, dependencies: project.dependencies });
        } catch (versionErr) {
          logger.error(`Version snapshot failed for ${project._id}: ${versionErr.message}`);
        }
      }
    }
    const access = { level: ctx.level, canEdit: ctx.canEdit, canUseAi: ctx.canUseAi, canManage: ctx.canManage, isOwner: ctx.isOwner };
    if (lite) return { ...(await this.toEditorView(project)), access };
    project.files = await hydrateFiles(project.files);
    return { ...project.toObject(), access };
  }

  /** Shared projects only accept a write that names the revision it was based on, and that revision must still be current. */
  async assertBaseRevision(id, baseRevision) {
    const expected = parseRevision(baseRevision);
    if (expected === null) {
      if (!(await projectAccess.isShared(id))) return;
      throw new AppError(MISSING_REVISION, 428);
    }
    const current = await Project.findById(id).select('revision').lean();
    if (!current) throw new NotFoundError('Project');
    if ((current.revision || 0) !== expected) throw revisionConflict(current.revision || 0);
  }

  async createManualVersion(id, userId, label) {
    const project = await this.getById(id, userId, { minLevel: 'editor' });
    const storedFiles = await dehydrateFiles(project.files);
    return require('../history/versionNumbers').createVersion({ projectId: project._id, userId: userId || project.userId || null, label, prefix: 'Manual Snapshot', files: storedFiles, dependencies: project.dependencies });
  }

  async delete(id, userId) {
    // Deleting a project (and its conversations, versions and sharing) is reserved for its owner.
    await projectAccess.requireProjectAccess(id, userId, 'owner');
    const project = await Project.findOneAndDelete({ _id: id });
    if (!project) throw new NotFoundError('Project');

    // Cascade
    await Promise.all([
      Conversation.deleteMany({ projectId: id }),
      ProjectVersion.deleteMany({ projectId: id }),
      ProjectFile.deleteMany({ projectId: id }),
      require('../../models/ProjectSharing').deleteMany({ projectId: id })
    ]);
    require('../search/projectIndexHooks').dispose(id); // project closed: stop its language servers
    return project;
  }

  async getFiles(id, userId) {
    const project = await this.getById(id, userId);
    // Prefer the relational store when populated; fall back to embedded
    const rel = await ProjectFile.find({ projectId: project._id }).sort({ path: 1 }).lean();
    if (rel.length > 0) {
      return hydrateFiles(rel.map(this._toEmbedded));
    }
    return hydrateFiles(project.files);
  }

  /**
   * Returns everything about a project's source tree at once —
   * used by GET /api/projects/:id/source and by the Prompt Engine UI.
   */
  async getSource(id, userId) {
    const project = await this.getById(id, userId);
    const files = await ProjectFile.find({ projectId: project._id })
      .sort({ path: 1 })
      .lean();

    const effective = await hydrateFiles(files.length ? files : (project.files || []).map(f => ({
      path: f.path, content: f.content, language: f.language,
      encoding: f.encoding, blob: f.blob,
      size: Buffer.byteLength(f.content || '', 'utf8'),
      isEntry: false, isConfig: false
    })));

    return {
      projectId: project._id,
      name: project.name,
      description: project.description,
      framework: project.settings?.framework || 'react',
      styling: project.settings?.styling || 'tailwindcss',
      designSystem: project.settings?.designSystem,
      totalFiles: effective.length,
      totalSize: effective.reduce((s, f) => s + (f.size || 0), 0),
      tree: this._buildTree(effective.map(f => f.path)),
      files: effective.map(f => ({
        path: f.path,
        language: f.language,
        size: f.size || Buffer.byteLength(f.content || '', 'utf8'),
        isEntry: !!f.isEntry,
        isConfig: !!f.isConfig,
        content: f.content
      }))
    };
  }

  async updateFile(id, userId, path, content, { baseRevision = null, idempotencyKey = null, kind = null } = {}) {
    await projectAccess.requireProjectAccess(id, userId, 'editor');
    if (typeof path !== 'string' || !path.trim() || typeof content !== 'string') throw new ValidationError('A file path and string content are required.');
    // Plain object: only the file list and revision are needed, so no Mongoose document is built for the whole project.
    const project = await Project.findById(id).select('files revision lastTransactionId').lean();
    if (!project) throw new NotFoundError('Project');
    const expected = parseRevision(baseRevision);
    // Every file save names the revision it was based on (on every project), so a stale tab can never overwrite newer work.
    if (expected === null) throw new AppError(MISSING_REVISION, 428);
    if (expected !== (project.revision || 0)) throw revisionConflict(project.revision || 0);
    const language = this._detectLanguage(path);
    const files = project.files.map((f) => (typeof f.toObject === 'function' ? f.toObject() : f));
    const fileIndex = files.findIndex((f) => f.path === path);
    if (fileIndex > -1) files[fileIndex] = { ...files[fileIndex], content, blob: null, encoding: 'utf8' };
    else files.push({ path, content, language });

    // Compare-and-set on the stated revision, recorded in the project history: a concurrent writer makes this fail instead of being overwritten.
    const result = await require('../history/projectHistory').commitProjectChange({
      projectId: id, userId, kind: kind || (fileIndex > -1 ? 'manual_save' : 'file_create'), label: `${fileIndex > -1 ? 'Edited' : 'Created'} ${path}`,
      source: 'project.updateFile', baseRevision: expected, files, project, idempotencyKey
    });
    const saved = result.project;

    require('../search/projectIndexHooks').invalidate(saved._id); // manual save: cached symbols are stale
    saved.files = await hydrateFiles(saved.files);
    return saved;
  }

  /* ---------------------------- internals ---------------------------- */

  /**
   * Reconcile ProjectFile documents with `Project.files`.
   * - upserts each embedded file
   * - deletes any ProjectFile whose path is no longer present
   */
  async _syncFiles(project, origin = {}) {
    try {
      const embedded = Array.isArray(project.files) ? project.files : [];
      const paths = embedded.map(f => f.path);

      // Delete files that were removed
      if (paths.length) {
        await ProjectFile.deleteMany({
          projectId: project._id,
          path: { $nin: paths }
        });
      } else {
        await ProjectFile.deleteMany({ projectId: project._id });
        return;
      }

      // Upsert every embedded file
      const ops = embedded.map(f => ({
        updateOne: {
          filter: { projectId: project._id, path: f.path },
          update: {
            $set: {
              projectId: project._id,
              userId: project.userId || null,
              path: f.path,
              content: String(f.content || ''),
              language: f.language || this._detectLanguage(f.path),
              encoding: f.encoding || 'utf8',
              blob: f.blob || null,
              size: f.blob?.size ?? (f.encoding === 'base64' ? Buffer.byteLength(f.content || '', 'base64') : Buffer.byteLength(f.content || '', 'utf8')),
              isBinary: f.encoding === 'base64',
              origin: {
                generator: origin.generator || 'scaffolder',
                provider:  origin.provider  || '',
                model:     origin.model     || '',
                promptRunId: origin.promptRunId || null
              }
            }
          },
          upsert: true
        }
      }));
      if (ops.length) await ProjectFile.bulkWrite(ops, { ordered: false });
    } catch (err) {
      // Sync failures must never break Project.create — log and continue
      logger.error(`ProjectFile sync failed for ${project._id}: ${err.message}`);
    }
  }

  _toEmbedded(doc) {
    return {
      path: doc.path,
      content: doc.content,
      language: doc.language,
      encoding: doc.encoding || 'utf8',
      blob: doc.blob || null,
      size: doc.size,
      isEntry: doc.isEntry,
      isConfig: doc.isConfig
    };
  }

  _buildTree(paths) {
    const root = {};
    for (const p of paths) {
      const parts = p.split('/');
      let cur = root;
      for (let i = 0; i < parts.length; i++) {
        const name = parts[i];
        const leaf = i === parts.length - 1;
        cur[name] = cur[name] || (leaf ? { __file: true, __path: p } : {});
        if (!leaf) cur = cur[name];
      }
    }
    return root;
  }

  _detectLanguage(path) {
    if (path.endsWith('.jsx')) return 'jsx';
    if (path.endsWith('.js')) return 'javascript';
    if (path.endsWith('.css')) return 'css';
    if (path.endsWith('.html')) return 'html';
    if (path.endsWith('.json')) return 'json';
    return 'text';
  }
}

module.exports = new ProjectService();
module.exports.revisionFilter = revisionFilter;
module.exports.revisionConflict = revisionConflict;
