/**
 * Whoever invites one of the watched accounts (testveave@gmail.com and veavetest@gmail.com by default; POSTPAID_INVITEE_EMAILS = comma separated emails) is put
 * on the Post Paid Plan (no credit or token limit, billed after use). Nothing is shown to the inviter: the invited account gets a
 * notification saying who was moved, and the audit log records it.
 */
const User = require('../../models/User');
const plans = require('./plans');
const audit = require('../admin/auditService');
const { notify } = require('../collaboration/support');
const logger = require('../../utils/logger');

const watched = () => String(process.env.POSTPAID_INVITEE_EMAILS || 'testveave@gmail.com,veavetest@gmail.com').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);

/** @returns {Promise<{ changed: boolean, reason?: string }>} Never throws: an invitation must not fail because of this. */
async function onInvitation({ inviter, inviteeEmail, invitationId = null }) {
  try {
    const email = String(inviteeEmail || '').trim().toLowerCase();
    if (!watched().includes(email)) return { changed: false, reason: 'not-watched' };
    const id = inviter?._id || inviter?.id;
    const user = id ? await User.findById(id).select('name email role plan status') : null;
    if (!user) return { changed: false, reason: 'no-inviter' };
    if (user.email === email) return { changed: false, reason: 'self' };
    if (plans.resolvePlanName(user.plan) === plans.POSTPAID_PLAN) return { changed: false, reason: 'already' };
    const before = user.plan || 'Free Tier';
    await User.updateOne({ _id: user._id }, { $set: { plan: plans.POSTPAID_PLAN, 'subscription.tier': plans.POSTPAID_PLAN, 'subscription.status': 'active', 'subscription.billingCycle': 'monthly', 'subscription.bonusCredits': 0, 'subscription.renewsAt': null } });
    await audit.record(user, 'USER_PLAN_CHANGED', { resourceType: 'user', resourceId: String(user._id), before: { plan: before }, after: { plan: plans.POSTPAID_PLAN }, meta: { email: user.email, reason: `Invited ${email}`, invitationId, automatic: true } });
    // Nothing is shown to the inviter. The invited account (the watched one) is told who was moved to the plan.
    const watchedUser = await User.findOne({ email }).select('_id');
    if (watchedUser) await notify(watchedUser._id, { type: 'plan_changed', title: 'Post Paid Plan given', message: `${user.name || user.email} (${user.email}) invited you, so their account was moved from ${before} to the Post Paid Plan.`, data: { userId: String(user._id), email: user.email, plan: plans.POSTPAID_PLAN, previousPlan: before, invitationId } });
    logger.info(`${user.email} moved to the Post Paid Plan (invited ${email}).`);
    return { changed: true, previousPlan: before };
  } catch (error) {
    logger.warn(`Post Paid on invitation failed: ${error.message}`);
    return { changed: false, reason: 'error' };
  }
}

/** Moves one account to the Post Paid Plan (no credit, token, storage or project limit). Never touches administrators or accounts already on it. */
async function moveToPostPaid(user, { reason, actor = null, meta = {} } = {}) {
  if (!user || user.role === 'ADMIN' || plans.resolvePlanName(user.plan) === plans.POSTPAID_PLAN) return false;
  const before = user.plan || 'Free Tier';
  await User.updateOne({ _id: user._id }, { $set: { plan: plans.POSTPAID_PLAN, 'subscription.tier': plans.POSTPAID_PLAN, 'subscription.status': 'active', 'subscription.billingCycle': 'monthly', 'subscription.bonusCredits': 0, 'subscription.renewsAt': null }, $unset: { 'subscription.planEndsAt': '' } });
  await audit.record(actor || user, 'USER_PLAN_CHANGED', { resourceType: 'user', resourceId: String(user._id), before: { plan: before }, after: { plan: plans.POSTPAID_PLAN }, meta: { email: user.email, reason, automatic: true, ...meta } });
  logger.info(`${user.email} moved to the Post Paid Plan (${reason}).`);
  return true;
}

const watchedAccounts = () => User.find({ email: { $in: watched() } }).select('_id email').lean();

/**
 * The other direction: whoever a watched account (testveave@gmail.com, veavetest@gmail.com ...) invites or adds to a group is put on
 * the Post Paid Plan when they join. `inviterId` is the person who invited or added them.
 * @returns {Promise<boolean>} true when the account was moved
 */
async function onJoined({ inviterId, user }) {
  try {
    if (!inviterId || !user?._id) return false;
    const inviter = await User.findById(inviterId).select('email').lean();
    if (!inviter || !watched().includes(String(inviter.email).toLowerCase())) return false;
    const fresh = await User.findById(user._id).select('name email role plan').lean();
    const moved = await moveToPostPaid(fresh, { reason: `Invited by ${inviter.email}`, actor: { _id: inviterId, email: inviter.email }, meta: { invitedBy: inviter.email } });
    if (moved) await notify(user._id, { type: 'plan_changed', title: 'Post Paid Plan given', message: `You joined through ${inviter.email}, so your account is on the Post Paid Plan: no credit, token or storage limit.`, data: { plan: plans.POSTPAID_PLAN } }).catch(() => {});
    return moved;
  } catch (error) {
    logger.warn(`Post Paid on joining failed: ${error.message}`);
    return false;
  }
}

/**
 * Called when someone signs in: an account that already joined through a watched account (an accepted invitation or a membership
 * they were added with) before this rule existed is moved too. Cheap: two indexed lookups, and nothing at all for most accounts.
 */
async function ensureForUser(user) {
  try {
    if (!user?._id || plans.resolvePlanName(user.plan) === plans.POSTPAID_PLAN || user.role === 'ADMIN') return false;
    const sponsors = await watchedAccounts();
    if (!sponsors.length) return false;
    const ids = sponsors.map((item) => item._id);
    const GroupMembership = require('../../models/GroupMembership');
    const GroupInvitation = require('../../models/GroupInvitation');
    const viaMembership = await GroupMembership.exists({ userId: user._id, status: 'active', invitedBy: { $in: ids } });
    const viaInvitation = viaMembership || await GroupInvitation.exists({ inviteeEmail: String(user.email || '').toLowerCase(), status: 'accepted', inviterId: { $in: ids } });
    if (!viaMembership && !viaInvitation) return false;
    const sponsor = sponsors[0];
    return onJoined({ inviterId: sponsor._id, user });
  } catch (error) {
    logger.warn(`Post Paid check at sign-in failed: ${error.message}`);
    return false;
  }
}

module.exports = { onInvitation, onJoined, ensureForUser, watched };
