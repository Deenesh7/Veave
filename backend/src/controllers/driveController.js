const drive = require('../services/drive/googleDriveService');

const send = (res, body, status = 200) => res.status(status).json({ success: true, ...body });
const wrap = (handler) => async (req, res, next) => { try { await handler(req, res); } catch (error) { next(error); } };
const uid = (req) => String(req.user._id || req.user.id);

// Only the account's e-mail and name are ever returned; tokens stay on the server.
exports.status = wrap(async (req, res) => send(res, { drive: await drive.status(uid(req)) }));
exports.connect = wrap(async (req, res) => send(res, { url: drive.authUrl(uid(req)) }));
exports.disconnect = wrap(async (req, res) => send(res, { drive: await drive.disconnect(uid(req)) }));
// Can the Drive links in the instruction be opened (public first, then this account)? Nothing is downloaded; only names and reasons return.
exports.checkLinks = wrap(async (req, res) => send(res, { links: await drive.checkLinks(uid(req), String(req.body?.text || '').slice(0, 4000)) }));
// The box in the Google Drive window: paste a link, see whether it is public and what is in it.
exports.previewLink = wrap(async (req, res) => send(res, { preview: await drive.previewLink(uid(req), String(req.body?.text || '').slice(0, 1000)) }));
// A picture of a pasted link, fetched by the server (the key never reaches the page): the public way, or with this user's account.
exports.linkThumbnail = wrap(async (req, res) => {
  const { buffer, contentType } = await drive.thumbnail(uid(req), req.params.fileId, req.query.access === 'public' ? { anonymous: true } : null, req.query.size);
  res.set({ 'Content-Type': /^image\//.test(contentType) ? contentType : 'image/jpeg', 'Cache-Control': 'private, max-age=600', 'X-Content-Type-Options': 'nosniff' }).send(buffer);
});
exports.settings = wrap(async (req, res) => send(res, { drive: await drive.setUseDriveMedia(uid(req), Boolean(req.body?.useDriveMedia)) }));
exports.browse = wrap(async (req, res) => send(res, await drive.browse(uid(req), { folderId: String(req.query.folderId || 'root'), query: String(req.query.q || ''), kind: ['image', 'video'].includes(req.query.kind) ? req.query.kind : 'all', pageToken: String(req.query.pageToken || '') })));

exports.thumbnail = wrap(async (req, res) => {
  const { buffer, contentType } = await drive.thumbnail(uid(req), req.params.fileId);
  res.set({ 'Content-Type': /^image\//.test(contentType) ? contentType : 'image/jpeg', 'Cache-Control': 'private, max-age=600', 'X-Content-Type-Options': 'nosniff' }).send(buffer);
});

// A full-size look at a file before it is chosen: pictures are shown at screen size, videos as they are (up to the site's video limit).
exports.preview = wrap(async (req, res) => {
  const userId = uid(req);
  const file = await drive.getFile(userId, req.params.fileId);
  const video = String(file.mimeType).startsWith('video/');
  const { buffer } = await drive.download(userId, req.params.fileId, { maxBytes: video ? (Number.parseInt(process.env.TEMPLATE_VIDEO_MAX_BYTES, 10) || 25 * 1024 * 1024) : 40 * 1024 * 1024 });
  if (video) return res.set({ 'Content-Type': file.mimeType, 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' }).send(buffer);
  const small = await require('sharp')(buffer).rotate().resize({ width: 1400, height: 1400, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
  return res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' }).send(small);
});

// Google redirects the browser here (no login header is possible): the signed state says which user started the connection.
exports.callback = async (req, res) => {
  const back = (query) => res.redirect(`${drive.clientUrl()}/template-studio?${new URLSearchParams(query)}`);
  if (req.query.error) return back({ drive: 'error', message: req.query.error === 'access_denied' ? 'Google Drive access was not allowed.' : 'Google did not complete the connection.' });
  try {
    await drive.completeConnection({ code: req.query.code, state: req.query.state });
    return back({ drive: 'connected' });
  } catch (error) {
    return back({ drive: 'error', message: error.statusCode && error.statusCode < 500 ? error.message : 'Google Drive could not be connected. Try again.' });
  }
};
