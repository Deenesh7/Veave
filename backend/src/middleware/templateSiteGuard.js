/**
 * What a member of someone else's site may do, as decided by the project's admin (see services/collaboration/sharingService):
 *
 *   - the AI is off for them          -> every route that runs the AI is refused;
 *   - they were given only some pages -> only those pages can be opened or changed, and everything that reaches the whole website
 *                                        (theme, page list, versions, shared pictures, the whole-site AI run) is refused.
 *
 * The owner, and people who manage the project, are never limited. Mounted on /api/template-sites/:siteId.
 */
const mongoose = require('mongoose');
const { ForbiddenError, NotFoundError } = require('../utils/errors');

const AI_ROUTES = [
  /^POST \/generate$/, /^POST \/pages\/[^/]+\/(regenerate|retry)$/, /^POST \/images\/generate$/, /^POST \/images\/[^/]+\/enhance$/,
  /^POST \/documents(\/from-url)?$/, /^POST \/documents\/[^/]+\/(retry|integrate)$/
];
// Routes that change or reveal the website as a whole, which a person limited to some pages must not reach.
const WHOLE_SITE_ROUTES = [
  /^(PATCH|DELETE) \/$/, /^PUT \/theme$/, /^POST \/pages$/, /^PATCH \/pages\/reorder$/, /^\w+ \/(versions|history|branches|promote)(\/|$)/, /^POST \/generate$/,
  /^POST \/images\/(swap|remove)$/, /^(PATCH|DELETE) \/images\/[^/]+$/, /^POST \/images\/[^/]+\/(replace|enhancement)$/, /^GET \/images\/[^/]+\/versions$/
];
const PAGE_ROUTE = /^\w+ \/pages\/([0-9a-f]{24})(\/|$)/i;

module.exports = async function templateSiteGuard(req, res, next) {
  try {
    const siteId = req.params.siteId;
    const uid = String(req.user?._id || req.user?.id || '');
    if (!uid || !mongoose.isValidObjectId(siteId)) return next();
    const TemplateSite = require('../models/TemplateSite');
    const site = await TemplateSite.findOne({ _id: siteId, status: 'active' }).select('userId projectId').lean();
    if (!site || String(site.userId) === uid) return next();
    const access = require('../services/collaboration/projectAccess');
    const { level, ai, pageIds } = await access.levelForProject({ _id: site.projectId, userId: site.userId }, uid);
    if (!level || access.LEVELS[level] < access.LEVELS.editor) return next(); // the route's own check answers "not found"

    const key = `${req.method} ${req.path.replace(/\/+$/, '') || '/'}`;
    if (pageIds && pageIds.length) {
      const allowed = new Set(pageIds);
      if (WHOLE_SITE_ROUTES.some((pattern) => pattern.test(key))) {
        throw new ForbiddenError('You were given only some pages of this website, so this change is not available to you.', 'PAGE_LIMITED');
      }
      const match = PAGE_ROUTE.exec(key);
      if (match && !allowed.has(match[1])) throw new NotFoundError('Page');
      const bodyPage = req.body && typeof req.body.pageId === 'string' ? req.body.pageId : null;
      if (bodyPage && !allowed.has(bodyPage)) throw new NotFoundError('Page');
    }
    if (!ai && AI_ROUTES.some((pattern) => pattern.test(key))) {
      throw new ForbiddenError('AI is not turned on for you on this project. Ask a project admin to give you AI access.', 'AI_ACCESS_DISABLED');
    }
    return next();
  } catch (error) {
    return next(error);
  }
};
