const mongoose = require('mongoose');

// Grants a group (or a single user) access to a project at a permission level. The project owner is implicit.
const projectSharingSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
  targetType: { type: String, enum: ['group', 'user'], required: true },
  groupId: { type: mongoose.Schema.Types.ObjectId, ref: 'Group', default: null },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  // 'none' only appears on an override share: it takes away the access a member would otherwise get through a group.
  permission: { type: String, enum: ['none', 'viewer', 'editor', 'admin'], default: 'viewer' },
  // Whether this grant may run the AI on the project. Shares made before this field existed (no value) allow it.
  aiAccess: { type: Boolean, default: true },
  // On an override share: the pages of the website this person may open and change. Empty = every page.
  pageIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  // A per-member share made by a project admin ("this person gets exactly this"): it replaces what the person would get through a group.
  override: { type: Boolean, default: false },
  grantedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true }
}, { timestamps: true });

projectSharingSchema.pre('validate', function requireOneTarget(next) {
  if (this.targetType === 'group' && !this.groupId) return next(new Error('groupId is required for a group share'));
  if (this.targetType === 'user' && !this.userId) return next(new Error('userId is required for a user share'));
  return next();
});

projectSharingSchema.index({ projectId: 1, groupId: 1 }, { unique: true, partialFilterExpression: { targetType: 'group' } });
projectSharingSchema.index({ projectId: 1, userId: 1 }, { unique: true, partialFilterExpression: { targetType: 'user' } });
projectSharingSchema.index({ groupId: 1 });
projectSharingSchema.index({ userId: 1 });

module.exports = mongoose.model('ProjectSharing', projectSharingSchema);
