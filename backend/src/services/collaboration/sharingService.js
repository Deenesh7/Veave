const mongoose = require('mongoose');
const Project = require('../../models/Project');
const ProjectSharing = require('../../models/ProjectSharing');
const Group = require('../../models/Group');
const GroupMembership = require('../../models/GroupMembership');
const User = require('../../models/User');
const { AppError, NotFoundError, ValidationError, ForbiddenError, ConflictError } = require('../../utils/errors');
const { notify, audit, sid } = require('./support');
const access = require('./projectAccess');
const { requireMember, ADMIN_ROLES, userId } = require('./groupService');

const PERMISSIONS = ['viewer', 'editor', 'admin'];

function toShare(share, { group, user } = {}) {
  return {
    id: sid(share._id),
    projectId: sid(share.projectId),
    targetType: share.targetType,
    permission: share.permission,
    grantedBy: sid(share.grantedBy),
    createdAt: share.createdAt,
    group: group ? { id: sid(group._id), name: group.name, groupId: group.groupId } : null,
    user: user ? { id: sid(user._id), name: user.name, email: user.email, avatar: user.avatar || '' } : null
  };
}

/** A caller can only grant up to their own level, and only the owner can hand out "admin". */
function assertCanGrant(level, permission) {
  if (!PERMISSIONS.includes(permission)) throw new ValidationError('Permission must be viewer, editor or admin.');
  if (permission === 'admin' && level !== 'owner') throw new ForbiddenError('Only the project owner can grant admin access.', 'OWNER_REQUIRED');
}

async function listShares(user, projectId) {
  const { project, level } = await access.requireProjectAccess(projectId, user, 'admin');
  const shares = await ProjectSharing.find({ projectId }).sort({ createdAt: 1 }).lean();
  const [groups, users, owner] = await Promise.all([
    Group.find({ _id: { $in: shares.filter((s) => s.groupId).map((s) => s.groupId) } }).select('name groupId').lean(),
    User.find({ _id: { $in: shares.filter((s) => s.userId).map((s) => s.userId) } }).select('name email avatar').lean(),
    project.userId ? User.findById(project.userId).select('name email avatar').lean() : null
  ]);
  const groupById = new Map(groups.map((g) => [String(g._id), g]));
  const userById = new Map(users.map((u) => [String(u._id), u]));
  return {
    myLevel: level,
    owner: owner ? { id: sid(owner._id), name: owner.name, email: owner.email, avatar: owner.avatar || '' } : null,
    shares: shares.map((s) => toShare(s, { group: groupById.get(String(s.groupId)), user: userById.get(String(s.userId)) }))
  };
}

async function shareProject(user, projectId, { groupId, userId: targetUserId, email, permission = 'viewer' } = {}) {
  const { project, level } = await access.requireProjectAccess(projectId, user, 'admin');
  assertCanGrant(level, permission);
  const actorId = userId(user);

  if (groupId) {
    const { group } = await requireMember(user, groupId, { roles: ADMIN_ROLES }); // you must administer the group you share into
    let share;
    try {
      share = await ProjectSharing.findOneAndUpdate(
        { projectId, targetType: 'group', groupId },
        { $set: { permission, grantedBy: actorId }, $setOnInsert: { projectId, targetType: 'group', groupId } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    } catch (error) {
      if (error.code === 11000) throw new ConflictError('This project is already shared with that group.', 'ALREADY_SHARED');
      throw error;
    }
    await audit(actorId, 'project.shared_with_group', { projectId, groupId, meta: { permission } });
    const members = await GroupMembership.find({ groupId, status: 'active', userId: { $ne: actorId } }).select('userId').lean();
    await notify(members.map((m) => m.userId), {
      type: 'project_shared', title: `${project.name} was shared with ${group.name}`, message: `You can ${permission === 'viewer' ? 'view' : 'edit'} this project.`,
      data: { projectId: sid(projectId), groupId: sid(groupId), permission }
    });
    return toShare(share, { group });
  }

  let target = null;
  if (targetUserId) target = await User.findById(targetUserId).select('name email avatar');
  else if (email) target = await User.findOne({ email: String(email).trim().toLowerCase() }).select('name email avatar');
  if (!target) throw new AppError('No registered Veave user has that email.', 404);
  if (sid(target._id) === sid(project.userId)) throw new ValidationError('That user already owns this project.');
  const share = await ProjectSharing.findOneAndUpdate(
    { projectId, targetType: 'user', userId: target._id },
    { $set: { permission, grantedBy: actorId }, $setOnInsert: { projectId, targetType: 'user', userId: target._id } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  await audit(actorId, 'project.shared_with_user', { projectId, targetUserId: target._id, meta: { permission } });
  await notify(target._id, { type: 'project_shared', title: `${user.name || 'Someone'} shared ${project.name} with you`, data: { projectId: sid(projectId), permission } });
  return toShare(share, { user: target });
}

async function loadShare(projectId, shareId) {
  if (!mongoose.isValidObjectId(shareId)) throw new NotFoundError('Share');
  const share = await ProjectSharing.findOne({ _id: shareId, projectId });
  if (!share) throw new NotFoundError('Share');
  return share;
}

async function updateSharePermission(user, projectId, shareId, permission) {
  const { level } = await access.requireProjectAccess(projectId, user, 'admin');
  assertCanGrant(level, permission);
  const share = await loadShare(projectId, shareId);
  // A non-owner cannot touch (demote) an admin grant: admins cannot lock each other, or the owner's grants, out.
  if (share.permission === 'admin' && level !== 'owner') throw new ForbiddenError('Only the project owner can change an admin grant.', 'OWNER_REQUIRED');
  share.permission = permission;
  share.grantedBy = userId(user);
  await share.save();
  await audit(userId(user), 'project.share_permission_changed', { projectId, groupId: share.groupId, targetUserId: share.userId, meta: { permission } });
  return toShare(share);
}

async function unshare(user, projectId, shareId) {
  const { project, level } = await access.requireProjectAccess(projectId, user, 'admin');
  const share = await loadShare(projectId, shareId);
  if (share.permission === 'admin' && level !== 'owner') throw new ForbiddenError('Only the project owner can remove an admin grant.', 'OWNER_REQUIRED');
  await share.deleteOne();
  await audit(userId(user), 'project.unshared', { projectId, groupId: share.groupId, targetUserId: share.userId });
  if (share.targetType === 'user') await notify(share.userId, { type: 'project_unshared', title: `Access to ${project.name} was removed`, data: { projectId: sid(projectId) } });
  else {
    const members = await GroupMembership.find({ groupId: share.groupId, status: 'active', userId: { $ne: userId(user) } }).select('userId').lean();
    await notify(members.map((m) => m.userId), { type: 'project_unshared', title: `${project.name} is no longer shared with your group`, data: { projectId: sid(projectId), groupId: sid(share.groupId) } });
  }
  return { unshared: true };
}

const LEVEL_LABEL = access.levelName;

async function describeProjects(projects, uid, accessByProject) {
  const owners = await User.find({ _id: { $in: projects.map((p) => p.userId).filter(Boolean) } }).select('name email avatar').lean();
  const ownerById = new Map(owners.map((o) => [String(o._id), o]));
  const groupIds = [...new Set([...accessByProject.values()].flatMap((a) => a.groupIds))];
  const groups = await Group.find({ _id: { $in: groupIds } }).select('name groupId').lean();
  const groupById = new Map(groups.map((g) => [String(g._id), g]));
  return projects.map((p) => {
    const info = accessByProject.get(String(p._id)) || { rank: 0, groupIds: [], direct: false };
    return {
      ...p,
      access: LEVEL_LABEL(info.rank),
      canEdit: info.rank >= access.LEVELS.editor,
      owner: ownerById.get(String(p.userId)) ? { id: sid(p.userId), name: ownerById.get(String(p.userId)).name, email: ownerById.get(String(p.userId)).email } : null,
      groups: info.groupIds.map((id) => groupById.get(id)).filter(Boolean).map((g) => ({ id: sid(g._id), name: g.name })),
      sharedDirectly: info.direct
    };
  });
}

const LIST_SELECT = '-files.content -files.blob';

async function listSharedWithMe(user) {
  const uid = userId(user);
  const shared = await access.listSharedWithUser(uid);
  const ids = [...shared.keys()];
  if (!ids.length) return [];
  const projects = await Project.find({ _id: { $in: ids }, userId: { $ne: uid }, status: 'active' }).select(LIST_SELECT).sort({ updatedAt: -1 }).lean();
  return describeProjects(projects, uid, shared);
}

async function listGroupProjects(user, groupId) {
  const { membership } = await requireMember(user, groupId);
  const uid = userId(user);
  const shares = await ProjectSharing.find({ groupId, targetType: 'group' }).lean();
  if (!shares.length) return [];
  const mine = await access.listSharedWithUser(uid);
  const projects = await Project.find({ _id: { $in: shares.map((s) => s.projectId) }, status: 'active' }).select(LIST_SELECT).sort({ updatedAt: -1 }).lean();
  const rows = await describeProjects(projects, uid, new Map(projects.map((p) => {
    const share = shares.find((s) => String(s.projectId) === String(p._id));
    let rank = access.LEVELS[share.permission];
    if (ADMIN_ROLES.includes(membership.role)) rank = Math.max(rank, access.LEVELS.admin);
    const own = sid(p.userId) === uid;
    return [String(p._id), { rank: own ? access.LEVELS.owner : Math.max(rank, mine.get(String(p._id))?.rank || 0), groupIds: [String(groupId)], direct: false }];
  })));
  // The people who administer each project: members given the project's admin role (a direct "admin" share).
  const adminShares = await ProjectSharing.find({ projectId: { $in: projects.map((p) => p._id) }, targetType: 'user', permission: 'admin' }).select('projectId userId').lean();
  const adminUsers = await User.find({ _id: { $in: adminShares.map((s) => s.userId) } }).select('name email avatar').lean();
  const adminById = new Map(adminUsers.map((u) => [sid(u._id), { id: sid(u._id), name: u.name, email: u.email }]));
  return rows.map((row) => ({
    ...row,
    groupPermission: shares.find((s) => String(s.projectId) === String(row._id))?.permission,
    admins: adminShares.filter((s) => String(s.projectId) === String(row._id)).map((s) => adminById.get(sid(s.userId))).filter(Boolean)
  }));
}

async function createGroupProject(user, groupId, { name, description = '', permission } = {}) {
  const { group } = await requireMember(user, groupId, { roles: ADMIN_ROLES });
  const projectName = String(name || '').trim();
  if (projectName.length < 1 || projectName.length > 100) throw new ValidationError('Project name must be 1-100 characters.');
  const level = PERMISSIONS.includes(permission) && permission !== 'admin' ? permission : (group.settings?.defaultProjectPermission || 'editor');
  const projectService = require('../project/projectService');
  const { scaffoldReactProject } = require('../project/reactScaffolder');
  const files = scaffoldReactProject([], { projectName });
  const project = await projectService.create(userId(user), { name: projectName, description, files });
  await ProjectSharing.create({ projectId: project._id, targetType: 'group', groupId, permission: level, grantedBy: userId(user) });
  await audit(userId(user), 'project.created_for_group', { projectId: project._id, groupId, meta: { permission: level } });
  const members = await GroupMembership.find({ groupId, status: 'active', userId: { $ne: userId(user) } }).select('userId').lean();
  await notify(members.map((m) => m.userId), {
    type: 'project_shared', title: `New project in ${group.name}: ${projectName}`, data: { projectId: sid(project._id), groupId: sid(groupId), permission: level }
  });
  return { _id: project._id, name: project.name, description: project.description, permission: level };
}

/**
 * Makes a member of the group an admin of one of the group's projects (or takes that role away).
 * Who may: the group's owner and admins. The person must be an active member of the group and not the project's owner.
 */
async function setProjectAdmin(user, groupId, projectId, targetUserId, enable) {
  const { group } = await requireMember(user, groupId, { roles: ADMIN_ROLES });
  if (!mongoose.isValidObjectId(projectId) || !mongoose.isValidObjectId(targetUserId)) throw new NotFoundError('Project');
  const shared = await ProjectSharing.exists({ projectId, groupId, targetType: 'group' });
  const project = shared && await Project.findOne({ _id: projectId, status: 'active' }).select('name userId').lean();
  if (!project) throw new NotFoundError('Project');
  if (!(await GroupMembership.exists({ groupId, userId: targetUserId, status: 'active' }))) throw new ValidationError('Only a member of this group can be made a project admin.');
  if (sid(project.userId) === String(targetUserId)) throw new ValidationError('That member already owns this project.');
  const actorId = userId(user);

  if (enable) {
    await ProjectSharing.findOneAndUpdate(
      { projectId, targetType: 'user', userId: targetUserId },
      { $set: { permission: 'admin', grantedBy: actorId }, $setOnInsert: { projectId, targetType: 'user', userId: targetUserId } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    await notify(targetUserId, { type: 'role_changed', title: `You are now an admin of ${project.name}`, message: `Assigned in ${group.name}.`, data: { projectId: sid(projectId), groupId: sid(group._id) } });
  } else {
    const removed = await ProjectSharing.findOneAndDelete({ projectId, targetType: 'user', userId: targetUserId, permission: 'admin' });
    if (!removed) throw new NotFoundError('Project admin');
    await notify(targetUserId, { type: 'role_changed', title: `You are no longer an admin of ${project.name}`, message: 'You still have the access the group gives you.', data: { projectId: sid(projectId), groupId: sid(group._id) } });
  }
  await audit(actorId, enable ? 'project.admin_assigned' : 'project.admin_removed', { projectId, groupId, targetUserId });
  return { projectId: sid(projectId), userId: String(targetUserId), admin: Boolean(enable) };
}

/* ------------------------------------------------ what each member may do on a project ------------------------------------------------ */

// What a project admin can choose for one person. "default" removes the choice: the person gets what the group's share gives.
const MEMBER_ACCESS = {
  none: { permission: 'none', aiAccess: false },
  viewer: { permission: 'viewer', aiAccess: false },
  editor_no_ai: { permission: 'editor', aiAccess: false },
  editor: { permission: 'editor', aiAccess: true }
};
const MEMBER_ACCESS_MODES = ['default', ...Object.keys(MEMBER_ACCESS)];

function modeOf(share) {
  if (!share || !share.override) return 'default';
  if (share.permission === 'none') return 'none';
  if (share.permission === 'viewer') return 'viewer';
  return share.aiAccess === false ? 'editor_no_ai' : 'editor';
}

/** The write itself (no permission check: callers have made it). */
async function applyMemberAccess(projectId, targetUserId, mode, grantedBy, pageIds = []) {
  if (mode === 'default') {
    await ProjectSharing.deleteOne({ projectId, targetType: 'user', userId: targetUserId, override: true });
    return;
  }
  const wanted = MEMBER_ACCESS[mode];
  await ProjectSharing.findOneAndUpdate(
    { projectId, targetType: 'user', userId: targetUserId },
    { $set: { permission: wanted.permission, aiAccess: wanted.aiAccess, override: true, grantedBy, pageIds: wanted.permission === 'none' ? [] : pageIds }, $setOnInsert: { projectId, targetType: 'user', userId: targetUserId } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
}

/** Sets what one person may do on one project. Only a project admin may; never on the owner or on someone who manages the project. */
/** The pages of the project's website that can be chosen for a person (empty when the project is not a website). */
async function pagesOfProject(projectId) {
  const TemplateSite = require('../../models/TemplateSite');
  const TemplatePage = require('../../models/TemplatePage');
  const sites = await TemplateSite.find({ projectId, status: 'active' }).select('_id').lean();
  if (!sites.length) return [];
  return TemplatePage.find({ siteId: { $in: sites.map((site) => site._id) } }).sort({ order: 1, createdAt: 1 }).select('name route').lean();
}

async function setMemberAccess(user, projectId, targetUserId, mode, { notifyTarget = true, pageIds = [] } = {}) {
  if (!MEMBER_ACCESS_MODES.includes(mode)) throw new ValidationError('Access must be one of: default, none, viewer, editor_no_ai, editor.');
  if (!mongoose.isValidObjectId(targetUserId)) throw new NotFoundError('User');
  const { project, level } = await access.requireProjectAccess(projectId, user, 'admin');
  if (sid(project.userId) === sid(targetUserId)) throw new ValidationError('The project owner always has full access.');
  const target = await User.findById(targetUserId).select('name email');
  if (!target) throw new NotFoundError('User');
  const current = await access.levelForProject(project, sid(targetUserId));
  if (current.level && access.LEVELS[current.level] >= access.LEVELS.admin && level !== 'owner') throw new ForbiddenError('Only the project owner can change what a project admin can do.', 'OWNER_REQUIRED');
  const actorId = userId(user);
  let pages = [];
  if (Array.isArray(pageIds) && pageIds.length && mode !== 'default' && mode !== 'none') {
    const valid = new Set((await pagesOfProject(projectId)).map((page) => sid(page._id)));
    pages = [...new Set(pageIds.map(String))];
    if (pages.some((id) => !valid.has(id))) throw new ValidationError('Choose pages of this project.');
    if (pages.length === valid.size) pages = []; // every page is the same as no restriction
  }
  await applyMemberAccess(projectId, targetUserId, mode, actorId, pages);
  await audit(actorId, 'project.member_access_set', { projectId, targetUserId, meta: { mode } });
  if (notifyTarget) {
    const text = { default: 'You now have the same access as the rest of the group.', none: 'You no longer have access to it.', viewer: 'You can now view it only.', editor_no_ai: 'You can now edit it, without the AI.', editor: 'You can now edit it and use the AI.' }[mode];
    await notify(targetUserId, { type: 'project_access_changed', title: `Your access to ${project.name} changed`, message: text, data: { projectId: sid(projectId), mode } });
  }
  return { userId: sid(targetUserId), mode };
}

/** What each person has been given on a project by a project admin (people without a choice are "default"). */
async function listMemberAccess(user, projectId) {
  await access.requireProjectAccess(projectId, user, 'admin');
  const rows = await ProjectSharing.find({ projectId, targetType: 'user', override: true }).select('userId permission aiAccess override pageIds').lean();
  return { access: Object.fromEntries(rows.map((row) => [sid(row.userId), modeOf(row)])), pages: Object.fromEntries(rows.filter((row) => row.pageIds?.length).map((row) => [sid(row.userId), row.pageIds.map(sid)])) };
}

/**
 * One member's access to every project of a group, for the member's page: what they have on each project (and which pages of it).
 * Anyone in the group can read it; only project admins can change it (setMemberAccess).
 */
async function memberAccessOverview(user, groupId, targetUserId) {
  const { membership } = await requireMember(user, groupId);
  const target = await GroupMembership.findOne({ groupId, userId: targetUserId, status: 'active' }).select('role').lean();
  if (!target) throw new NotFoundError('Member');
  const shares = await ProjectSharing.find({ groupId, targetType: 'group' }).select('projectId permission').lean();
  const projects = shares.length ? await Project.find({ _id: { $in: shares.map((share) => share.projectId) }, status: 'active' }).select('name userId').sort({ name: 1 }).lean() : [];
  const overrides = projects.length ? await ProjectSharing.find({ projectId: { $in: projects.map((project) => project._id) }, targetType: 'user', userId: targetUserId, override: true }).select('projectId permission aiAccess override pageIds').lean() : [];
  const byProject = new Map(overrides.map((row) => [sid(row.projectId), row]));
  const groupPermission = new Map(shares.map((share) => [sid(share.projectId), share.permission]));
  const canChange = ADMIN_ROLES.includes(membership.role);
  const out = [];
  for (const project of projects) {
    const id = sid(project._id);
    const managed = ['owner', 'admin'].includes(target.role) || sid(project.userId) === sid(targetUserId);
    const row = byProject.get(id);
    const pages = await pagesOfProject(project._id);
    const level = await access.levelForProject(project, sid(targetUserId));
    out.push({
      projectId: id, name: project.name, managed, owner: sid(project.userId) === sid(targetUserId),
      mode: modeOf(row), groupPermission: groupPermission.get(id) || 'viewer',
      level: level.level, canUseAi: Boolean(level.ai),
      pages: pages.map((page) => ({ id: sid(page._id), name: page.name, route: page.route })),
      pageIds: row?.pageIds?.length ? row.pageIds.map(sid) : []
    });
  }
  return { canChange, role: target.role, projects: out };
}

module.exports = { memberAccessOverview, applyMemberAccess, setMemberAccess, listMemberAccess, MEMBER_ACCESS_MODES, setProjectAdmin, createGroupProject, listShares, shareProject, updateSharePermission, unshare, listSharedWithMe, listGroupProjects, PERMISSIONS };
