/** The Post Paid Plan for admins: how many accounts are on it, how they got there, and what they used this month. */
const mongoose = require('mongoose');
const User = require('../../models/User');
const AIUsage = require('../../models/AIUsage');
const Project = require('../../models/Project');
const AdminAuditLog = require('../../models/AdminAuditLog');
const plansModule = require('../billing/plans');

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const monthStart = () => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), 1); };

async function overview(query = {}) {
  const plan = plansModule.POSTPAID_PLAN;
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, Number.parseInt(query.limit, 10) || 20));
  const base = { plan };
  const search = String(query.search || '').trim().slice(0, 80);
  const filter = search ? { ...base, $or: [{ name: new RegExp(escapeRegex(search), 'i') }, { email: new RegExp(escapeRegex(search), 'i') }] } : base;
  const since = monthStart();

  const [total, suspended, newThisMonth, rows, allIds, matching] = await Promise.all([
    User.countDocuments(base),
    User.countDocuments({ ...base, status: 'suspended' }),
    User.countDocuments({ ...base, updatedAt: { $gte: since } }),
    User.find(filter).select('name email status createdAt updatedAt').sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    User.find(base).select('_id').lean(),
    search ? User.countDocuments(filter) : null
  ]);
  const pageIds = rows.map((row) => row._id);
  const idsAll = allIds.map((row) => row._id);

  const sumUsage = (ids) => AIUsage.aggregate([{ $match: { userId: { $in: ids }, createdAt: { $gte: since } } }, { $group: { _id: '$userId', tokens: { $sum: '$totalTokens' }, requests: { $sum: 1 } } }]);
  const [usageRows, totalsRows, projectRows, changes] = await Promise.all([
    sumUsage(pageIds),
    AIUsage.aggregate([{ $match: { userId: { $in: idsAll }, createdAt: { $gte: since } } }, { $group: { _id: null, tokens: { $sum: '$totalTokens' }, requests: { $sum: 1 } } }]),
    Project.aggregate([{ $match: { userId: { $in: pageIds } } }, { $group: { _id: '$userId', projects: { $sum: 1 } } }]),
    AdminAuditLog.find({ action: 'USER_PLAN_CHANGED', resourceType: 'user', 'after.plan': plan, resourceId: { $in: pageIds.map(String) } }).sort({ createdAt: -1 }).select('resourceId meta createdAt actorEmail').lean()
  ]);
  const usage = new Map(usageRows.map((row) => [String(row._id), row]));
  const projects = new Map(projectRows.map((row) => [String(row._id), row.projects]));
  const change = new Map();
  for (const entry of changes) if (!change.has(entry.resourceId)) change.set(entry.resourceId, entry);

  return {
    plan,
    totals: { users: total, active: total - suspended, suspended, changedThisMonth: newThisMonth, tokensThisMonth: totalsRows[0]?.tokens || 0, requestsThisMonth: totalsRows[0]?.requests || 0 },
    page, pages: Math.max(1, Math.ceil((matching ?? total) / limit)), total: matching ?? total,
    users: rows.map((user) => {
      const id = String(user._id);
      const entry = change.get(id);
      const invited = /^Invited /.test(entry?.meta?.reason || '');
      return {
        id, name: user.name, email: user.email, status: user.status || 'active',
        since: entry?.createdAt || user.updatedAt || user.createdAt,
        how: entry ? (invited ? entry.meta.reason : (entry.meta?.automatic ? 'Automatic' : `Set by ${entry.actorEmail || 'an admin'}`)) : 'Set before records were kept',
        tokensThisMonth: usage.get(id)?.tokens || 0, requestsThisMonth: usage.get(id)?.requests || 0, projects: projects.get(id) || 0
      };
    })
  };
}

module.exports = { overview };
