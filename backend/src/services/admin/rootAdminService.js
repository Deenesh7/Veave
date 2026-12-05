/**
 * The root administrator: the single account that may create and remove other administrators.
 *
 * Who is root:
 *   0. the account with ROOT_ADMIN_EMAIL (testveave@gmail.com by default), when it exists: it is always the root, and no other account is;
 *   1. an account already marked isRootAdmin;
 *   2. otherwise the OLDEST active administrator (this is how an existing installation with one admin becomes root);
 *   3. otherwise, on a database with no administrator at all, the first email of ADMIN_EMAILS (a one-time bootstrap).
 * ADMIN_EMAILS is NOT a way to add administrators later: once a root exists it is ignored, so a restart can never re-promote an account
 * the root removed, and nobody gains access just because their email is listed.
 */
const User = require('../../models/User');
const AdminAuditLog = require('../../models/AdminAuditLog');
const logger = require('../../utils/logger');

const pinnedEmail = () => String(process.env.ROOT_ADMIN_EMAIL || 'testveave@gmail.com').trim().toLowerCase();

/**
 * The pinned account is the root administrator and nobody else is. A different account that was root loses that role (it stays an
 * ordinary administrator, so nobody is locked out of the dashboard). Skipped when the pinned account does not exist or is suspended.
 */
async function pinRootAdmin() {
  const email = pinnedEmail();
  if (!email) return null;
  const pinned = await User.findOne({ email, status: { $ne: 'suspended' } });
  if (!pinned) return null;
  if (pinned.role === 'ADMIN' && pinned.isRootAdmin === true && !(await User.exists({ isRootAdmin: true, _id: { $ne: pinned._id } }))) return null;
  const others = await User.find({ isRootAdmin: true, _id: { $ne: pinned._id } }).select('_id email');
  for (const other of others) {
    await User.updateOne({ _id: other._id }, { $set: { isRootAdmin: false } });
    await AdminAuditLog.create({ actorId: pinned._id, actorEmail: 'system', action: 'ROOT_ADMIN_REMOVED', resourceType: 'user', resourceId: String(other._id), before: { isRootAdmin: true }, after: { isRootAdmin: false }, meta: { email: other.email, reason: `${email} is the root administrator` } }).catch(() => {});
    logger.warn(`${other.email} is no longer the root administrator: ${email} is.`);
  }
  pinned.role = 'ADMIN';
  pinned.isRootAdmin = true;
  await pinned.save();
  await AdminAuditLog.create({ actorId: pinned._id, actorEmail: 'system', action: 'ROOT_ADMIN_SET', resourceType: 'user', resourceId: String(pinned._id), after: { isRootAdmin: true }, meta: { how: 'ROOT_ADMIN_EMAIL', email } }).catch(() => {});
  logger.info(`${email} is the root administrator (ROOT_ADMIN_EMAIL).`);
  return pinned;
}

async function ensureRootAdmin() {
  const pinned = await pinRootAdmin();
  if (pinned) return pinned;
  if (await User.exists({ isRootAdmin: true })) return null;
  let candidate = await User.findOne({ role: 'ADMIN', status: { $ne: 'suspended' } }).sort({ createdAt: 1 });
  let how = 'oldest administrator';
  if (!candidate) {
    const first = String(process.env.ADMIN_EMAILS || '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean)[0];
    if (!first) return null;
    candidate = await User.findOne({ email: first });
    if (!candidate) { logger.warn(`ADMIN_EMAILS names ${first}, but that account does not exist yet. Register it, then restart the server.`); return null; }
    candidate.role = 'ADMIN';
    how = 'ADMIN_EMAILS bootstrap';
  }
  candidate.isRootAdmin = true;
  await candidate.save();
  await AdminAuditLog.create({ actorId: candidate._id, actorEmail: 'system', action: 'ROOT_ADMIN_SET', resourceType: 'user', resourceId: String(candidate._id), after: { isRootAdmin: true }, meta: { how, email: candidate.email } }).catch(() => {});
  logger.info(`${candidate.email} is the root administrator (${how}).`);
  return candidate;
}

module.exports = { ensureRootAdmin, pinRootAdmin };
