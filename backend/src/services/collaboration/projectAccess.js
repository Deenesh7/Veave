const mongoose = require('mongoose');
const Project = require('../../models/Project');
const ProjectSharing = require('../../models/ProjectSharing');
const GroupMembership = require('../../models/GroupMembership');
const Group = require('../../models/Group');
const User = require('../../models/User');
const { NotFoundError, ForbiddenError } = require('../../utils/errors');

/**
 * Single source of truth for "what may this user do with this project".
 *
 *   owner   the project's owner account (a project without an owner has no owner level: see levelForProject)
 *   admin   may manage sharing and permissions of the project
 *   editor  may change files and run the AI on the project
 *   viewer  read-only
 *
 * Access is recomputed from the database on every request, so removing a member or revoking a share takes effect
 * immediately, whatever session or token the user is holding.
 */
const LEVELS = { viewer: 1, editor: 2, admin: 3, owner: 4 };
const levelName = (rank) => Object.keys(LEVELS).find((key) => LEVELS[key] === rank) || null;
const idOf = (value) => (value && value._id ? String(value._id) : value ? String(value) : '');
const asObjectId = (value) => (mongoose.isValidObjectId(value) ? new mongoose.Types.ObjectId(String(value)) : null);

/** The caller's active memberships, plus an "admin" membership in every sub-group of a group they own or administer. */
async function activeMemberships(userId) {
  if (!userId) return [];
  const direct = await GroupMembership.find({ userId, status: 'active' }).select('groupId role').lean();
  const managed = direct.filter((m) => ['owner', 'admin'].includes(m.role)).map((m) => m.groupId);
  if (!managed.length) return direct;
  const children = await Group.find({ parentId: { $in: managed } }).select('_id').lean();
  const byGroup = new Map(direct.map((m) => [String(m.groupId), m]));
  for (const child of children) {
    const existing = byGroup.get(String(child._id));
    if (!existing) direct.push({ groupId: child._id, role: 'admin', inherited: true });
    else if (!['owner', 'admin'].includes(existing.role)) existing.role = 'admin';
  }
  return direct;
}

/** Computes the caller's access to an already-loaded project document (needs `_id` and `userId`). */
async function levelForProject(project, userId) {
  const uid = idOf(userId);
  const ownerId = idOf(project.userId);
  // Access always comes from an account. A missing owner never grants anything: projects are only created with an owner (Project
  // model), so an ownerless project is legacy data that only the root administrator can open, until it is given an owner with
  // scripts/assign-ownerless-project.cjs. A project id on its own is never a credential.
  if (!uid) return { level: null, via: null, ai: false };
  if (ownerId && ownerId === uid) return { level: 'owner', via: 'owner', ai: true };
  // The root administrator can open, edit and use the AI on any project (its own unlimited credits pay for it).
  if (await User.exists({ _id: asObjectId(uid), role: 'ADMIN', isRootAdmin: true, status: { $ne: 'suspended' } })) return { level: 'admin', via: { type: 'root' }, ai: true, pageIds: null };
  if (!ownerId) return { level: null, via: null, ai: false };

  const memberships = await activeMemberships(uid);
  const roleByGroup = new Map(memberships.map((m) => [String(m.groupId), m.role]));
  const shares = await ProjectSharing.find({
    projectId: project._id,
    $or: [
      { targetType: 'user', userId: asObjectId(uid) },
      ...(memberships.length ? [{ targetType: 'group', groupId: { $in: memberships.map((m) => m.groupId) } }] : [])
    ]
  }).select('targetType groupId permission aiAccess override pageIds').lean();

  let best = 0;
  let via = null;
  let ai = false;
  let managed = false;
  for (const share of shares) {
    if (share.targetType === 'user' && share.override) continue; // handled below: it replaces the group access
    let rank = LEVELS[share.permission] || 0;
    let allowsAi = share.aiAccess !== false;
    // Group owners/admins manage the projects shared with their group.
    if (share.targetType === 'group' && ['owner', 'admin'].includes(roleByGroup.get(String(share.groupId)))) { rank = Math.max(rank, LEVELS.admin); allowsAi = true; managed = true; }
    if (share.targetType === 'group' && roleByGroup.get(String(share.groupId)) === 'editor') rank = Math.max(rank, LEVELS.editor);
    if (rank >= LEVELS.editor && allowsAi) ai = true;
    if (rank > best) { best = rank; via = share.targetType === 'group' ? { type: 'group', groupId: String(share.groupId) } : { type: 'user' }; }
  }
  // "This person gets exactly this" (set by a project admin) wins over the group, except for the people who manage the group.
  const direct = shares.find((share) => share.targetType === 'user' && share.override);
  if (direct && !managed) {
    const rank = LEVELS[direct.permission] || 0;
    return { level: levelName(rank), via: { type: 'user' }, ai: rank >= LEVELS.editor && direct.aiAccess !== false, pageIds: direct.pageIds?.length ? direct.pageIds.map(String) : null };
  }
  return { level: levelName(best), via, ai: best >= LEVELS.editor && ai };
}

/**
 * Loads a project and enforces a minimum access level.
 * Unknown ids, and projects the caller has no access to at all, are both "not found" so ids cannot be probed.
 * A caller that can see the project but lacks the level gets 403.
 */
async function requireProjectAccess(projectId, user, minLevel = 'viewer', { select = null, needAi = false } = {}) {
  if (!mongoose.isValidObjectId(projectId)) throw new NotFoundError('Project');
  const userId = user ? idOf(user._id || user.id || user) : null;
  const doc = await Project.findById(projectId).select(select ? `${select} userId revision` : 'userId revision name').lean();
  if (!doc) throw new NotFoundError('Project');
  const { level, via, ai } = await levelForProject(doc, userId);
  if (!level) throw new NotFoundError('Project');
  if (LEVELS[level] < LEVELS[minLevel]) {
    throw new ForbiddenError(minLevel === 'editor' ? 'You have view-only access to this project.' : `This action needs ${minLevel} access to the project.`, 'INSUFFICIENT_PROJECT_ACCESS');
  }
  if (needAi && !ai) throw new ForbiddenError('AI is not turned on for you on this project. Ask a project admin to give you AI access.', 'AI_ACCESS_DISABLED');
  return { project: doc, level, via, canUseAi: Boolean(ai), canEdit: LEVELS[level] >= LEVELS.editor, canManage: LEVELS[level] >= LEVELS.admin, isOwner: level === 'owner' };
}

/** Mongo filter for a single project the caller may access at `minLevel`. Throws when access is denied. */
async function accessibleQuery(projectId, user, minLevel = 'viewer') {
  await requireProjectAccess(projectId, user, minLevel);
  return { _id: projectId };
}

/** Does anyone besides the owner have access (i.e. is this a collaborative project)? */
async function isShared(projectId) {
  return !!(await ProjectSharing.exists({ projectId }));
}

/** Projects shared with the caller (directly or via groups), excluding the ones they own. */
async function listSharedWithUser(userId) {
  const memberships = await activeMemberships(userId);
  const roleByGroup = new Map(memberships.map((m) => [String(m.groupId), m.role]));
  const shares = await ProjectSharing.find({
    $or: [
      { targetType: 'user', userId },
      ...(memberships.length ? [{ targetType: 'group', groupId: { $in: memberships.map((m) => m.groupId) } }] : [])
    ]
  }).lean();
  const byProject = new Map();
  const overrides = new Map();
  const managedProjects = new Set();
  for (const share of shares) {
    if (share.targetType === 'user' && share.override) { overrides.set(String(share.projectId), LEVELS[share.permission] || 0); continue; }
    if (share.targetType === 'group' && ['owner', 'admin'].includes(roleByGroup.get(String(share.groupId)))) managedProjects.add(String(share.projectId));
    let rank = LEVELS[share.permission] || 0;
    if (share.targetType === 'group' && ['owner', 'admin'].includes(roleByGroup.get(String(share.groupId)))) rank = Math.max(rank, LEVELS.admin);
    if (share.targetType === 'group' && roleByGroup.get(String(share.groupId)) === 'editor') rank = Math.max(rank, LEVELS.editor);
    const entry = byProject.get(String(share.projectId)) || { rank: 0, groupIds: [], direct: false };
    entry.rank = Math.max(entry.rank, rank);
    if (share.targetType === 'group') entry.groupIds.push(String(share.groupId)); else entry.direct = true;
    byProject.set(String(share.projectId), entry);
  }
  for (const [projectId, rank] of overrides) {
    if (managedProjects.has(projectId)) continue;
    if (!rank) { byProject.delete(projectId); continue; }
    const entry = byProject.get(projectId) || { rank: 0, groupIds: [], direct: true };
    entry.rank = rank;
    entry.direct = true;
    byProject.set(projectId, entry);
  }
  return byProject;
}

module.exports = { LEVELS, levelName, levelForProject, requireProjectAccess, accessibleQuery, isShared, listSharedWithUser, activeMemberships };
