const mongoose = require('mongoose');
const Project = require('../models/Project');
const preview = require('../services/preview/previewService');
const assetToken = require('../services/preview/previewAssetToken');
const { NotFoundError } = require('../utils/errors');

// Same visibility rule as opening a project: owner or collaborator with any access level (an ownerless project is not visible).
async function assertCanView(projectId, user) {
  await require('../services/collaboration/projectAccess').requireProjectAccess(projectId, user, 'viewer');
}

/**
 * GET /api/projects/:id/preview?hash=<client source hash>
 * Returns the stored, already compiled preview when it matches the source the browser is showing.
 * Without a matching hash it answers {match:false} (tiny) so the browser compiles its own unsaved edits.
 */
exports.getPrecompiledPreview = async (req, res, next) => {
  try {
    await assertCanView(req.params.id, req.user);
    res.set('Cache-Control', 'no-store');
    const doc = await preview.ensurePrecompiled(req.params.id);
    if (!doc) throw new NotFoundError('Project');
    const clientHash = String(req.query.hash || '');
    const base = { status: doc.status, token: doc.status === 'ready' ? assetToken.issue(doc.token) : null, sourceHash: doc.sourceHash, assetReport: doc.assetReport || null, compiledAt: doc.compiledAt, compileMs: doc.compileMs, error: doc.error || null };
    if (doc.status !== 'ready' || (clientHash && clientHash !== doc.sourceHash)) {
      return res.json({ success: true, data: { ...base, match: false } });
    }
    return res.json({ success: true, data: { ...base, match: true, token: assetToken.issue(doc.token), html: await preview.htmlOf(doc), bytes: doc.bytes } });
  } catch (error) {
    next(error);
  }
};

// GET /api/preview-assets/:token/<path under public/>   (capability URL: possession of the token is the access check)
exports.getPreviewAsset = async (req, res, next) => {
  try {
    const asset = await preview.readPreviewAsset(req.params.token, req.params[0]);
    if (!asset) return res.status(404).type('text/plain').send('Not found');
    res.set({
      // Opened on its own, an asset (an SVG, a page called a picture) cannot run anything on the app's origin: see assetHeaders.
      ...require('../services/preview/assetSecurity').assetHeaders(asset.contentType, { crossOrigin: true }),
      // The token expires, so a copy of a URL does not live for ever; the cache stays within one short window either way.
      'Cache-Control': 'public, max-age=300',
      ETag: `"${require('node:crypto').createHash('sha1').update(asset.buffer).digest('hex')}"`
    });
    if (req.headers['if-none-match'] === res.get('ETag')) return res.status(304).end();
    // Browsers play a video by asking for pieces of it (Range); Safari will not play one that cannot be served in pieces.
    res.set('Accept-Ranges', 'bytes');
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (range && (range[1] || range[2])) {
      const total = asset.buffer.length;
      const start = range[1] === '' ? Math.max(0, total - Number(range[2])) : Number(range[1]);
      const end = range[1] === '' || range[2] === '' ? total - 1 : Math.min(Number(range[2]), total - 1);
      if (start >= total || start > end) return res.status(416).set('Content-Range', `bytes */${total}`).end();
      res.status(206).set({ 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': String(end - start + 1) });
      return res.end(asset.buffer.subarray(start, end + 1));
    }
    return res.send(asset.buffer);
  } catch (error) {
    // A storage hiccup is not "this picture does not exist": tell the browser to try again shortly.
    if (error?.transient) return res.status(503).set('Retry-After', '1').type('text/plain').send('Temporarily unavailable');
    next(error);
  }
};
