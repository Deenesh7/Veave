/**
 * Google Drive for Veave: OAuth 2.0 (authorization-code flow, offline access), token storage and refresh, and read-only Drive API access.
 *
 *  - Permission asked: https://www.googleapis.com/auth/drive.readonly. Finding the right picture in a Drive needs search and read access to
 *    the files; nothing can be created, changed or deleted with it. (The narrower drive.file scope only sees files an app created or that
 *    were opened through a picker, so an AI could not search with it.)
 *  - Tokens are encrypted at rest (credentialVault, AES-256-GCM, bound to the user) and never leave the server. The browser only ever
 *    sees the connected account's e-mail address and name.
 *  - An expired access token is refreshed automatically; a revoked or expired grant marks the connection "needs-reconnect".
 *  - Requests are retried with back-off on rate limits and server errors; results are cached briefly; downloads are size-capped streams.
 */
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const DriveConnection = require('../../models/DriveConnection');
const vault = require('../hosting/credentialVault');
const { AppError } = require('../../utils/errors');
const logger = require('../../utils/logger');

const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const PROVIDER = 'google-drive';
const API = 'https://www.googleapis.com/drive/v3';
const FILE_FIELDS = 'id,name,mimeType,size,parents,description,modifiedTime,thumbnailLink,md5Checksum,imageMediaMetadata(width,height,rotation),videoMediaMetadata(width,height,durationMillis)';
const ID = /^[A-Za-z0-9_-]{6,128}$/;

class DriveError extends AppError {
  constructor(message, code, statusCode = 409) { super(message, statusCode); this.code = code; }
}

const service = {
  // Test seam: the network and the clock.
  deps: { fetch: (...args) => fetch(...args), now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }
};

const clientId = () => String(process.env.GOOGLE_CLIENT_ID || '').trim();
const clientSecret = () => String(process.env.GOOGLE_CLIENT_SECRET || '').trim();
const redirectUri = () => String(process.env.GOOGLE_DRIVE_CALLBACK_URL || `http://localhost:${process.env.PORT || 5001}/api/drive/callback`).trim();
const apiKey = () => String(process.env.GOOGLE_DRIVE_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
const clientUrl = () => process.env.CLIENT_URL || 'http://localhost:5173';
const configured = () => /\.apps\.googleusercontent\.com$/.test(clientId()) && Boolean(clientSecret());

function assertConfigured() {
  if (!configured()) throw new DriveError('Google Drive is not set up on this server. Ask the administrator to add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET and the Drive redirect address (GOOGLE_DRIVE_CALLBACK_URL).', 'DRIVE_NOT_CONFIGURED', 503);
}

/* ------------------------------------------------ OAuth ------------------------------------------------ */

/** The Google consent address. `state` is signed and short-lived: the callback only accepts what this server issued, for this user. */
function authUrl(userId) {
  assertConfigured();
  const state = jwt.sign({ uid: String(userId), purpose: 'drive-oauth', n: crypto.randomBytes(8).toString('hex') }, process.env.JWT_SECRET, { expiresIn: '10m' });
  const params = new URLSearchParams({ client_id: clientId(), redirect_uri: redirectUri(), response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false', state });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

function readState(state) {
  try {
    const payload = jwt.verify(String(state || ''), process.env.JWT_SECRET);
    if (payload.purpose !== 'drive-oauth' || !payload.uid) throw new Error('wrong purpose');
    return payload.uid;
  } catch { throw new DriveError('The Google sign-in expired or was not started here. Press "Connect Google Drive" again.', 'DRIVE_BAD_STATE', 400); }
}

async function tokenRequest(body) {
  const response = await service.deps.fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId(), client_secret: clientSecret(), ...body }) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error_description || data.error || `Google answered ${response.status}`), { googleError: data.error || '', status: response.status });
  return data;
}

/** Finishes the sign-in: exchanges the code, reads the account, stores the encrypted tokens. Returns the public connection view. */
async function completeConnection({ code, state }) {
  assertConfigured();
  const userId = readState(state);
  let tokens;
  try { tokens = await tokenRequest({ grant_type: 'authorization_code', code: String(code || ''), redirect_uri: redirectUri() }); }
  catch (error) { throw new DriveError(`Google did not accept the sign-in (${String(error.message).slice(0, 120)}). Try connecting again.`, 'DRIVE_CODE_REJECTED', 400); }
  if (!String(tokens.scope || '').includes(SCOPE)) throw new DriveError('Google Drive access was not granted. Connect again and allow Veave to read your Drive files.', 'DRIVE_SCOPE_MISSING', 400);
  const existing = await DriveConnection.findOne({ userId }).select('+refreshTokenEnc');
  const refreshToken = tokens.refresh_token || (existing?.refreshTokenEnc ? vault.decrypt(existing.refreshTokenEnc, { userId, provider: PROVIDER }) : '');
  if (!refreshToken) throw new DriveError('Google did not allow lasting access. Remove Veave from your Google account permissions and connect again.', 'DRIVE_NO_REFRESH', 400);
  const about = await rawJson(tokens.access_token, `${API}/about?fields=user(emailAddress,displayName)`);
  const doc = await DriveConnection.findOneAndUpdate({ userId }, {
    $set: {
      status: 'connected', googleEmail: about.user?.emailAddress || '', googleName: about.user?.displayName || '', scope: tokens.scope, lastError: '', connectedAt: new Date(), disconnectedAt: null,
      refreshTokenEnc: vault.encrypt(refreshToken, { userId, provider: PROVIDER }), accessTokenEnc: vault.encrypt(tokens.access_token, { userId, provider: PROVIDER }),
      accessTokenExpiresAt: new Date(service.deps.now() + (Number(tokens.expires_in) || 3600) * 1000)
    }
  }, { upsert: true, new: true, setDefaultsOnInsert: true });
  return publicView(doc);
}

async function rawJson(token, url) {
  const response = await service.deps.fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) throw new DriveError('Google Drive could not be read with the new sign-in. Try again.', 'DRIVE_UNREADABLE', 502);
  return response.json();
}

/* ------------------------------------------------ connection state ------------------------------------------------ */

function publicView(doc, extra = {}) {
  return {
    configured: configured(), connected: doc?.status === 'connected', status: doc?.status || 'disconnected', email: doc?.googleEmail || '', name: doc?.googleName || '',
    useDriveMedia: Boolean(doc?.useDriveMedia), lastError: doc?.lastError || '', connectedAt: doc?.connectedAt || null, publicLinks: Boolean(apiKey()), ...extra
  };
}

async function status(userId) {
  return publicView(await DriveConnection.findOne({ userId }));
}

/** The user's media setting, read where a generation starts. */
async function settings(userId) {
  const doc = await DriveConnection.findOne({ userId }).lean();
  return { useDriveMedia: Boolean(doc?.useDriveMedia), status: doc?.status || 'disconnected', email: doc?.googleEmail || '', lastError: doc?.lastError || '' };
}

async function setUseDriveMedia(userId, value) {
  const doc = await DriveConnection.findOne({ userId });
  if (value && doc?.status !== 'connected') throw new DriveError(doc?.status === 'needs-reconnect' ? 'Your Google Drive connection expired. Reconnect it first.' : 'Connect Google Drive first.', 'DRIVE_NOT_CONNECTED', 409);
  if (!doc) return publicView(null);
  doc.useDriveMedia = Boolean(value);
  await doc.save();
  return publicView(doc);
}

/** Disconnect: Google is asked to revoke the grant (best effort), the tokens are erased. Pictures already imported stay in the website. */
async function disconnect(userId) {
  const doc = await DriveConnection.findOne({ userId }).select('+refreshTokenEnc +accessTokenEnc');
  if (!doc) return publicView(null);
  try {
    const token = doc.refreshTokenEnc ? vault.decrypt(doc.refreshTokenEnc, { userId, provider: PROVIDER }) : '';
    if (token) await service.deps.fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }) }).catch(() => {});
  } catch { /* an unreadable token cannot be revoked; it is erased below */ }
  doc.status = 'disconnected'; doc.refreshTokenEnc = ''; doc.accessTokenEnc = ''; doc.accessTokenExpiresAt = null; doc.disconnectedAt = new Date(); doc.lastError = '';
  await doc.save();
  index.delete(String(userId));
  return publicView(doc);
}

const refreshing = new Map();

/** A valid access token for the user (refreshed when it is about to expire). Throws DriveError NOT_CONNECTED / REAUTH. */
async function accessToken(userId, { force = false } = {}) {
  const doc = await DriveConnection.findOne({ userId }).select('+refreshTokenEnc +accessTokenEnc');
  if (!doc || doc.status === 'disconnected') throw new DriveError('Google Drive is not connected. Connect it in the media settings.', 'NOT_CONNECTED', 409);
  if (doc.status === 'needs-reconnect') throw new DriveError('Your Google Drive connection expired or was revoked. Reconnect Google Drive to continue.', 'REAUTH', 409);
  const valid = !force && doc.accessTokenEnc && doc.accessTokenExpiresAt && doc.accessTokenExpiresAt.getTime() - service.deps.now() > 60 * 1000;
  if (valid) return vault.decrypt(doc.accessTokenEnc, { userId, provider: PROVIDER });
  const key = String(userId);
  if (!refreshing.has(key)) {
    refreshing.set(key, (async () => {
      try {
        const tokens = await tokenRequest({ grant_type: 'refresh_token', refresh_token: vault.decrypt(doc.refreshTokenEnc, { userId, provider: PROVIDER }) });
        await DriveConnection.updateOne({ userId }, { $set: { accessTokenEnc: vault.encrypt(tokens.access_token, { userId, provider: PROVIDER }), accessTokenExpiresAt: new Date(service.deps.now() + (Number(tokens.expires_in) || 3600) * 1000), lastError: '' } });
        return tokens.access_token;
      } catch (error) {
        if (error.googleError === 'invalid_grant' || error.status === 400 || error.status === 401) {
          await DriveConnection.updateOne({ userId }, { $set: { status: 'needs-reconnect', accessTokenEnc: '', accessTokenExpiresAt: null, lastError: 'Google no longer accepts this connection (it expired or was revoked).' } });
          throw new DriveError('Your Google Drive connection expired or was revoked. Reconnect Google Drive to continue.', 'REAUTH', 409);
        }
        throw new DriveError('Google could not be reached to renew the Drive connection. Try again in a moment.', 'DRIVE_UNAVAILABLE', 503);
      } finally { refreshing.delete(key); }
    })());
  }
  return refreshing.get(key);
}

/* ------------------------------------------------ Drive API ------------------------------------------------ */

const RETRY_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'backendError', 'quotaExceeded']);

/** One authorised request with refresh-on-401 and back-off on rate limits (429, 403 rate reasons) and server errors. */
async function request(userId, url, { headers = {}, attempts = 4, access = null } = {}) {
  // `access` is how a LINK is opened when the owner of the Drive is somebody else: as the connected user (default), or anonymously with
  // the server's Google API key (files shared as "Anyone with the link"). resourceKeys: { fileId: key } for older link-shared files.
  const anonymous = Boolean(access?.anonymous);
  if (anonymous) {
    if (!apiKey()) throw new DriveError('This link can only be opened with a Google sign-in. Connect Google Drive in the media settings, then generate again.', 'NEEDS_ACCESS', 409);
    if (url.startsWith(API)) url = `${url}${url.includes('?') ? '&' : '?'}key=${encodeURIComponent(apiKey())}`; // the key goes to the Drive API only, never to a picture server
  }
  const keys = Object.entries(access?.resourceKeys || {}).filter(([id, key]) => ID.test(id) && /^[A-Za-z0-9_-]{4,64}$/.test(String(key))).map(([id, key]) => `${id}/${key}`).join(',');
  if (keys) headers = { ...headers, 'x-goog-drive-resource-keys': keys };
  let token = anonymous ? null : await accessToken(userId);
  let refreshed = false;
  for (let attempt = 1; ; attempt += 1) {
    let response;
    try { response = await service.deps.fetch(url, { headers: token ? { ...headers, authorization: `Bearer ${token}` } : headers }); }
    catch (error) {
      if (attempt >= attempts) throw new DriveError('Google Drive could not be reached. Try again in a moment.', 'DRIVE_UNAVAILABLE', 503);
      await service.deps.sleep(300 * 2 ** attempt); continue;
    }
    if (response.ok || response.status === 206) return response;
    if (response.status === 401 && !refreshed && token) { refreshed = true; token = await accessToken(userId, { force: true }); continue; }
    let reason = '';
    if (response.status === 403) { try { reason = (await response.clone().json())?.error?.errors?.[0]?.reason || ''; } catch { /* no reason given */ } }
    const retriable = response.status === 429 || response.status >= 500 || (response.status === 403 && RETRY_REASONS.has(reason));
    if (retriable && attempt < attempts) {
      const wait = Math.min(8000, (Number(response.headers.get('retry-after')) || 0) * 1000 || 400 * 2 ** attempt) + Math.floor(Math.random() * 150);
      await service.deps.sleep(wait); continue;
    }
    if (anonymous && (response.status === 400 || response.status === 403)) {
      let why = ''; try { const body = await response.clone().json(); why = body?.error?.errors?.[0]?.reason || body?.error?.details?.[0]?.reason || ''; if (body?.error?.status === 'PERMISSION_DENIED' && /permission denied on the service/i.test(String(body?.error?.message || ''))) why = 'API_KEY_SERVICE_BLOCKED'; } catch { /* no reason given */ }
      if (/keyInvalid|API_KEY_INVALID|badRequest/.test(why) && response.status === 400) throw new DriveError('The Google API key set on this server is not valid, so public Drive links cannot be opened. Ask the administrator to check GOOGLE_DRIVE_API_KEY.', 'DRIVE_KEY_INVALID', 503);
      if (/accessNotConfigured|SERVICE_DISABLED|ipRefererBlocked|API_KEY_/.test(why)) throw new DriveError('The Google API key on this server is not allowed to use the Drive API. Ask the administrator to enable the Drive API for it.', 'DRIVE_KEY_INVALID', 503);
    }
    if (response.status === 404) throw new DriveError('That file is no longer in your Google Drive.', 'FILE_NOT_FOUND', 404);
    if (response.status === 403 && !retriable) throw new DriveError('Google Drive did not allow access to this file.', 'FILE_FORBIDDEN', 403);
    if (retriable) throw new DriveError('Google Drive is busy (rate limit reached). Try again in a minute.', 'DRIVE_RATE_LIMITED', 429);
    throw new DriveError(`Google Drive answered with an error (${response.status}).`, 'DRIVE_ERROR', 502);
  }
}

const cache = new Map();
const CACHE_MS = 2 * 60 * 1000;
function remember(key, value, ms = CACHE_MS) { if (cache.size > 300) cache.delete(cache.keys().next().value); cache.set(key, { at: service.deps.now(), ms, value }); return value; }
function recall(key) { const hit = cache.get(key); return hit && service.deps.now() - hit.at < hit.ms ? hit.value : null; }

const esc = (text) => String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const FOLDER = 'application/vnd.google-apps.folder';
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/avif'];
const VIDEO_TYPES = ['video/mp4', 'video/webm'];
// Documents the site's document reader understands (PDF and Office files), and the Google-native ones that are exported to Office files.
const DOCUMENT_TYPES = ['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/msword', 'application/vnd.ms-powerpoint', 'application/vnd.ms-excel'];
const GOOGLE_EXPORT = {
  'application/vnd.google-apps.document': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx' },
  'application/vnd.google-apps.presentation': { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ext: 'pptx' },
  'application/vnd.google-apps.spreadsheet': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx' }
};
const isDocument = (mime) => DOCUMENT_TYPES.includes(mime) || Boolean(GOOGLE_EXPORT[mime]);

/** One page of files. q is a Drive query; pageSize is capped at 200. */
async function list(userId, { q, pageToken = '', pageSize = 100, orderBy = 'modifiedTime desc', access = null }) {
  const key = `${userId}|${access?.anonymous ? 'anon' : 'user'}|${q}|${pageToken}|${pageSize}|${orderBy}`;
  const hit = recall(key);
  if (hit) return hit;
  const params = new URLSearchParams({ q, pageSize: String(Math.min(200, pageSize)), orderBy, fields: `nextPageToken,files(${FILE_FIELDS})`, spaces: 'drive', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true' });
  if (pageToken) params.set('pageToken', pageToken);
  const data = await (await request(userId, `${API}/files?${params}`, { access })).json();
  return remember(key, { files: data.files || [], nextPageToken: data.nextPageToken || '' });
}

const typeClause = (kind) => {
  const images = IMAGE_TYPES.map((type) => `mimeType='${type}'`);
  const videos = VIDEO_TYPES.map((type) => `mimeType='${type}'`);
  return kind === 'image' ? images : kind === 'video' ? videos : [...images, ...videos];
};

/** The Drive media browser: folders and supported pictures/videos of one folder, or a name search across the whole Drive. */
async function browse(userId, { folderId = 'root', query = '', kind = 'all', pageToken = '' } = {}) {
  if (folderId !== 'root' && !ID.test(folderId)) throw new DriveError('That folder is not valid.', 'BAD_ID', 400);
  const media = typeClause(kind);
  const search = String(query || '').trim().slice(0, 100);
  const parts = ['trashed=false'];
  if (search) parts.push(`name contains '${esc(search)}'`); else parts.push(`'${folderId}' in parents`);
  parts.push(`(${[...(search ? [] : [`mimeType='${FOLDER}'`]), ...media].join(' or ')})`);
  const result = await list(userId, { q: parts.join(' and '), pageToken, pageSize: 60, orderBy: 'folder,name' });
  const folders = result.files.filter((file) => file.mimeType === FOLDER).map((file) => ({ id: file.id, name: file.name }));
  const files = result.files.filter((file) => file.mimeType !== FOLDER).map(mediaView);
  return { folders, files, nextPageToken: result.nextPageToken, folderId, query: search };
}

function mediaView(file) {
  const video = String(file.mimeType).startsWith('video/');
  const meta = video ? file.videoMediaMetadata : file.imageMediaMetadata;
  return { id: file.id, name: file.name, mimeType: file.mimeType, kind: video ? 'video' : 'image', size: Number(file.size) || 0, width: meta?.width || 0, height: meta?.height || 0, durationSeconds: video && meta?.durationMillis ? Math.round(Number(meta.durationMillis) / 100) / 10 : null, modifiedTime: file.modifiedTime || '', hasThumbnail: Boolean(file.thumbnailLink) };
}

async function getFile(userId, fileId, access = null) {
  if (!ID.test(String(fileId))) throw new DriveError('That file is not valid.', 'BAD_ID', 400);
  const key = `file|${userId}|${access?.anonymous ? 'anon' : 'user'}|${fileId}`;
  const hit = recall(key);
  if (hit) return hit;
  const file = await (await request(userId, `${API}/files/${fileId}?${new URLSearchParams({ fields: FILE_FIELDS, supportsAllDrives: 'true' })}`, { access })).json();
  return remember(key, file);
}

/** The small preview picture Drive keeps for a file (fetched with the user's token and passed on; the link itself is never exposed). */
async function thumbnail(userId, fileId, access = null, size = 400) {
  const file = await getFile(userId, fileId, access);
  if (!file.thumbnailLink) throw new DriveError('This file has no preview.', 'NO_THUMBNAIL', 404);
  const url = String(file.thumbnailLink).replace(/=s\d+$/, `=s${Math.min(1600, Math.max(64, Number.parseInt(size, 10) || 400))}`);
  if (!/^https:\/\/[a-z0-9.-]+\.googleusercontent\.com\//i.test(url)) throw new DriveError('This file has no preview.', 'NO_THUMBNAIL', 404);
  const response = await request(userId, url, { access });
  return { buffer: Buffer.from(await response.arrayBuffer()), contentType: response.headers.get('content-type') || 'image/jpeg' };
}

/**
 * Downloads a file's bytes, refusing early (from the size Drive reports) and while streaming (a size that was wrong). Google-native
 * documents are not media and are refused. Returns { buffer, file }.
 */
async function download(userId, fileId, { maxBytes, access = null }) {
  const file = await getFile(userId, fileId, access);
  if (String(file.mimeType).startsWith('application/vnd.google-apps.')) throw new DriveError('This is a Google document, not a picture or video file.', 'NOT_MEDIA', 415);
  if (Number(file.size) > maxBytes) throw new DriveError(`This file is larger than ${Math.round(maxBytes / 1048576)} MB.`, 'TOO_LARGE', 413);
  const response = await request(userId, `${API}/files/${fileId}?${new URLSearchParams({ alt: 'media', supportsAllDrives: 'true' })}`, { access });
  return { buffer: await readCapped(response, maxBytes, file), file };
}

/** The bytes of a response, refused early or while streaming past the limit. A web page (a sign-in or confirmation page) is never taken for the file. */
async function readCapped(response, maxBytes, file) {
  if (/^text\/html/i.test(response.headers.get('content-type') || '') && !/html/i.test(String(file?.mimeType || ''))) {
    throw new DriveError('Google sent a web page (a confirmation or sign-in page) instead of the file, so it could not be downloaded.', 'DOWNLOAD_BLOCKED', 502);
  }
  const chunks = []; let total = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) throw new DriveError(`This file is larger than ${Math.round(maxBytes / 1048576)} MB.`, 'TOO_LARGE', 413);
      chunks.push(Buffer.from(value));
    }
  } finally { reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks);
}

/** A Google Doc, Slides or Sheets file exported as a Word, PowerPoint or Excel file (Drive allows about 10 MB of export). Returns { buffer, file, name }. */
async function exportFile(userId, fileId, { maxBytes, access = null }) {
  const file = await getFile(userId, fileId, access);
  const target = GOOGLE_EXPORT[file.mimeType];
  if (!target) throw new DriveError('Only Google Docs, Slides and Sheets can be exported.', 'NOT_MEDIA', 415);
  const response = await request(userId, `${API}/files/${fileId}/export?${new URLSearchParams({ mimeType: target.mime })}`, { access });
  return { buffer: await readCapped(response, maxBytes, { mimeType: target.mime }), file, name: `${String(file.name || 'document').replace(/\.[A-Za-z0-9]{2,5}$/, '')}.${target.ext}` };
}

/* ------------------------------------------------ media index (for the AI) ------------------------------------------------ */

const index = new Map();
const INDEX_MS = 10 * 60 * 1000;
const MAX_INDEX_FILES = () => Math.max(50, Math.min(2000, Number.parseInt(process.env.DRIVE_INDEX_MAX_FILES, 10) || 600));

/**
 * Every supported picture and video of the Drive (newest first, up to a limit, paged 200 at a time), with the names of the folders they
 * are in. Kept for ten minutes. Nothing is downloaded.
 */
async function mediaIndex(userId, { refresh = false } = {}) {
  const held = index.get(String(userId));
  if (held && !refresh && service.deps.now() - held.at < INDEX_MS) return held.value;
  const q = `trashed=false and (${typeClause('all').join(' or ')})`;
  const files = [];
  let pageToken = '';
  const limit = MAX_INDEX_FILES();
  do {
    const page = await list(userId, { q, pageToken, pageSize: 200 });
    files.push(...page.files);
    pageToken = page.nextPageToken;
  } while (pageToken && files.length < limit);
  const parents = [...new Set(files.flatMap((file) => file.parents || []))].slice(0, 150);
  const names = new Map();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(5, parents.length) }, async () => {
    while (next < parents.length) {
      const id = parents[next]; next += 1;
      try { const folder = await getFile(userId, id); names.set(id, { name: folder.name, parent: (folder.parents || [])[0] || null }); } catch (error) { if (error.code === 'REAUTH' || error.code === 'NOT_CONNECTED') throw error; }
    }
  }));
  const pathOf = (id) => { const out = []; let cursor = id; for (let i = 0; i < 3 && cursor && names.get(cursor); i += 1) { out.unshift(names.get(cursor).name); cursor = names.get(cursor).parent; } return out; };
  const items = files.slice(0, limit).map((file) => ({ ...mediaView(file), description: file.description || '', folders: pathOf((file.parents || [])[0]), md5: file.md5Checksum || '' }));
  const value = { items, truncated: Boolean(pageToken), at: service.deps.now() };
  index.set(String(userId), { at: service.deps.now(), value });
  return value;
}

/* ------------------------------------------------ links written in an instruction ------------------------------------------------ */

const LINK_FOLDER_LIMIT = () => Math.max(5, Math.min(300, Number.parseInt(process.env.DRIVE_LINK_MAX_FOLDERS, 10) || 120));
const LINK_DEPTH = () => Math.max(1, Math.min(8, Number.parseInt(process.env.DRIVE_LINK_MAX_DEPTH, 10) || 5));

/**
 * Opens one link the owner pasted. The owner does not have to own it: a file or folder shared with them, or with "Anyone with the link",
 * can be read. Tried as the connected account first (it sees what was shared with that account), then anonymously with the server's
 * Google API key (public links, no sign-in needed). Returns { file, access } or throws with the real reason. Drive permissions are
 * never bypassed: a link that neither way may read is reported as such.
 */
async function resolveLink(userId, link, { publicOnly = false } = {}) {
  const attempts = [];
  const connected = !publicOnly && userId ? await DriveConnection.findOne({ userId }).select('status').lean().catch(() => null) : null;
  const resourceKeys = link.resourceKey ? { [link.id]: link.resourceKey } : {};
  // Public access first (a link shared with "Anyone with the link" needs no sign-in at all); the connected account only when that fails.
  if (apiKey()) attempts.push({ anonymous: true, resourceKeys });
  if (connected && connected.status === 'connected') attempts.push({ resourceKeys });
  if (!attempts.length) {
    throw new DriveError(connected?.status === 'needs-reconnect'
      ? 'Your Google Drive connection expired or was revoked, so this link cannot be opened. Reconnect Google Drive in the media settings and generate again.'
      : publicOnly ? 'Public Google Drive links cannot be opened on this server yet (no Google API key is set). Ask the administrator, or connect Google Drive.'
        : 'This link cannot be opened without a Google sign-in (public links are not enabled on this server). Connect Google Drive in the media settings, then generate again.', 'NEEDS_ACCESS', 409);
  }
  let last = null;
  for (const access of attempts) {
    try { return { file: await getFile(userId, link.id, access), access }; }
    catch (error) { last = error; if (error.code === 'REAUTH') break; }
  }
  if (last && ['FILE_NOT_FOUND', 'FILE_FORBIDDEN'].includes(last.code)) {
    const triedAccount = attempts.some((item) => !item.anonymous);
    // Google answers "not found" both for a file that is private and for one that was deleted, so neither is claimed: only what Google said.
    if (!triedAccount && !publicOnly) throw new DriveError('Google Drive did not return this link to the public: it is private (not shared with "Anyone with the link") or it was deleted. If it is private, Connect your Google Drive (a file shared with your Google account works); if it should be public, set General access to "Anyone with the link" (Viewer).', 'NEEDS_ACCESS', 409);
    throw new DriveError(triedAccount ? 'Google Drive did not return this link, even with your connected account: it is private to someone else or it was deleted. It must be shared with "Anyone with the link" (Viewer), or with the Google account connected to Veave.' : 'Google Drive did not return this link to the public: it is private or it was deleted. Set General access to "Anyone with the link" (Viewer).', 'LINK_FORBIDDEN', 403);
  }
  throw last || new DriveError('This link could not be opened.', 'DRIVE_ERROR', 502);
}

/**
 * The pictures and videos behind the links of an instruction: a folder is read with all its sub-folders (paged 200 at a time, up to a
 * limit), a file link is one item. The same file reached twice (or the same picture saved twice, by checksum) is listed once. Nothing is
 * downloaded. Returns { items, stats, problems, truncated }; every link that could not be read is in `problems` with the reason, and
 * when nothing at all could be read the call throws that reason.
 */
async function linkIndex(userId, links, { onProgress = () => {}, publicOnly = false, documents = false } = {}) {
  const items = []; const docs = []; const problems = []; const seenId = new Set(); const seenSum = new Set();
  const stats = { links: links.length, folders: 0, files: 0, images: 0, videos: 0, other: 0, duplicates: 0, documents: 0 };
  const DOC_LIMIT = Math.max(1, Math.min(30, Number.parseInt(process.env.DRIVE_LINK_MAX_DOCUMENTS, 10) || 12));
  let truncated = false;
  const limit = MAX_INDEX_FILES();
  const take = (file, folders, access) => {
    const media = IMAGE_TYPES.includes(file.mimeType) || VIDEO_TYPES.includes(file.mimeType);
    stats.files += 1;
    if (!media) {
      // A document the site's reader understands is counted for the document import (and never taken as a picture); anything else is ignored.
      if (isDocument(file.mimeType)) {
        stats.documents += 1;
        if (documents && !seenId.has(file.id) && docs.length < DOC_LIMIT) { seenId.add(file.id); docs.push({ id: file.id, name: String(file.name || '').slice(0, 160), mimeType: file.mimeType, size: Number(file.size) || 0, folders, access: access.anonymous ? 'public' : 'user' }); }
        return;
      }
      stats.other += 1; return;
    }
    if (seenId.has(file.id) || (file.md5Checksum && seenSum.has(file.md5Checksum))) { stats.duplicates += 1; return; }
    if (items.length >= limit) { truncated = true; return; }
    seenId.add(file.id); if (file.md5Checksum) seenSum.add(file.md5Checksum);
    if (String(file.mimeType).startsWith('video/')) stats.videos += 1; else stats.images += 1;
    items.push({ ...mediaView(file), description: file.description || '', folders, md5: file.md5Checksum || '', access: access.anonymous ? 'public' : 'user' });
  };
  for (const link of links) {
    let opened;
    try { opened = await resolveLink(userId, link, { publicOnly }); }
    catch (error) { if (error.code === 'REAUTH') throw error; problems.push({ id: link.id, code: error.code || 'DRIVE_ERROR', message: error.message }); continue; }
    const { file: root, access } = opened;
    if (root.mimeType !== FOLDER) {
      const before = stats.other; take(root, [], access);
      if (stats.other > before) problems.push({ id: link.id, code: 'NOT_MEDIA', message: `"${String(root.name).slice(0, 80)}" is not a picture or video Veave can use (${String(root.mimeType).replace('application/vnd.google-apps.', 'Google ')}). Supported: JPEG, PNG, WebP, AVIF, MP4, WebM.` });
      continue;
    }
    const itemsBefore = items.length; const docsBefore = stats.documents; const foundBefore = stats.files; const dupBefore = stats.duplicates; const problemsBefore = problems.length;
    const queue = [{ id: root.id, path: [root.name], depth: 0 }];
    const visited = new Set([root.id]);
    while (queue.length) {
      const folder = queue.shift();
      stats.folders += 1;
      let pageToken = '';
      do {
        let page;
        try { page = await list(userId, { q: `'${folder.id}' in parents and trashed=false`, pageToken, pageSize: 200, orderBy: 'folder,name', access }); }
        catch (error) { if (error.code === 'REAUTH') throw error; problems.push({ id: folder.id, code: error.code || 'DRIVE_ERROR', message: `The folder "${folder.path.join(' / ')}" could not be read: ${error.message}` }); break; }
        for (const child of page.files) {
          if (child.mimeType === FOLDER) {
            if (folder.depth + 1 <= LINK_DEPTH() && !visited.has(child.id) && visited.size < LINK_FOLDER_LIMIT()) { visited.add(child.id); queue.push({ id: child.id, path: [...folder.path, child.name].slice(-3), depth: folder.depth + 1 }); }
            else truncated = true;
          } else take(child, folder.path.slice(-3), access);
        }
        pageToken = page.nextPageToken;
        onProgress({ ...stats });
        if (items.length >= limit) { truncated = truncated || Boolean(pageToken) || queue.length > 0; break; }
      } while (pageToken);
      if (items.length >= limit) break;
    }
    if (items.length === itemsBefore && stats.documents === docsBefore && stats.duplicates === dupBefore && problems.length === problemsBefore) {
      problems.push({ id: link.id, code: 'EMPTY_FOLDER', message: stats.files > foundBefore ? `The folder "${String(root.name).slice(0, 80)}" has ${stats.files - foundBefore} file${stats.files - foundBefore === 1 ? '' : 's'} but no pictures or videos Veave can use (JPEG, PNG, WebP, AVIF, MP4, WebM).` : `The folder "${String(root.name).slice(0, 80)}" is empty.` });
    }
  }
  if (!items.length && !docs.length && problems.length) { const error = new DriveError(problems.map((item) => item.message).join(' '), problems[0].code, 403); error.problems = problems; throw error; }
  return { items, documents: docs, stats, problems, truncated };
}

/* ------------------------------------------------ public (no sign-in) access ------------------------------------------------ */

const { extractDriveLinks, invalidDriveLinks } = require('./driveLinks');
/** The Drive links of a text ([{ kind, id, resourceKey }]). */
const resolvePublicDriveUrl = (text) => extractDriveLinks(text);
/** One public file's metadata (server API key only; no account is ever used). */
const getPublicFileMetadata = async (fileId) => { const { file } = await resolveLink(null, { kind: 'file', id: String(fileId) }, { publicOnly: true }); return file; };
/** A public folder with its sub-folders: pictures and videos, with counts and the reasons for anything that could not be read. */
const getPublicFolderContents = (folderId, options = {}) => linkIndex(null, [{ kind: 'folder', id: String(folderId), resourceKey: '' }], { ...options, publicOnly: true });
/** A public file's bytes, size-capped and not a Google document. */
const downloadPublicDriveFile = (fileId, { maxBytes }) => download(null, String(fileId), { maxBytes, access: { anonymous: true } });
/** Every public picture and video behind the links of a text, without any Google sign-in. */
const fetchPublicDriveMedia = (text, options = {}) => linkIndex(null, extractDriveLinks(text), { ...options, publicOnly: true });

/**
 * Before a generation: can each link in this text be opened, and how? Public ("Anyone with the link") first, then the user's connected
 * account. Returns [{ id, kind, name, ok, access: 'public' | 'account', code, message }]. No file is downloaded.
 */
async function checkLinks(userId, text) {
  const out = [];
  for (const raw of invalidDriveLinks(text)) out.push({ id: '', kind: null, name: '', ok: false, code: 'BAD_LINK', message: 'This does not look like a Google Drive file or folder link (it has no file or folder id). Copy the link again from Drive: Share → Copy link.', link: raw });
  for (const link of extractDriveLinks(text)) {
    try {
      const { file, access } = await resolveLink(userId, link);
      const folder = file.mimeType === FOLDER;
      out.push({ id: link.id, kind: folder ? 'folder' : 'file', name: String(file.name || '').slice(0, 120), mimeType: file.mimeType, role: folder ? 'folder' : IMAGE_TYPES.includes(file.mimeType) || VIDEO_TYPES.includes(file.mimeType) ? 'media' : isDocument(file.mimeType) ? 'document' : 'unsupported', ok: true, access: access.anonymous ? 'public' : 'account' });
    } catch (error) { out.push({ id: link.id, kind: link.kind, name: '', ok: false, code: error.code || 'DRIVE_ERROR', message: error.message }); }
  }
  return out;
}

/**
 * The pasted link as one box shows it: is it public or opened with the account, what is inside (pictures, videos, documents, with counts),
 * and the first pictures for a preview grid. Expected failures come back as { ok: false, code, message }, not as an error.
 */
async function previewLink(userId, text) {
  const bad = invalidDriveLinks(text);
  const links = extractDriveLinks(text);
  if (!links.length) return { ok: false, code: 'BAD_LINK', message: bad.length ? 'This does not look like a Google Drive file or folder link (it has no file or folder id). Copy the link again from Drive: Share → Copy link.' : 'Paste a Google Drive folder or file link.' };
  try {
    const { file, access } = await resolveLink(userId, links[0]);
    const found = await linkIndex(userId, [links[0]], { documents: true });
    const folder = file.mimeType === FOLDER;
    // For now the link box works with pictures and PDFs only (videos and Word, Sheets or Slides files are left out of what it shows and counts).
    const pictures = found.items.filter((item) => item.kind === 'image');
    const pdfs = found.documents.filter((doc) => doc.mimeType === 'application/pdf');
    return {
      ok: true, access: access.anonymous ? 'public' : 'account', kind: folder ? 'folder' : 'file', name: String(file.name || '').slice(0, 160),
      counts: { images: pictures.length, videos: 0, documents: pdfs.length, folders: found.stats.folders, other: found.stats.other, duplicates: found.stats.duplicates },
      items: pictures.slice(0, 60).map((item) => ({ id: item.id, name: item.name, kind: item.kind, mimeType: item.mimeType, width: item.width, height: item.height })),
      documents: pdfs.slice(0, 12).map((doc) => ({ id: doc.id, name: doc.name, mimeType: doc.mimeType })), truncated: Boolean(found.truncated) || pictures.length > 60, problems: found.problems.map((item) => item.message)
    };
  } catch (error) {
    if (error instanceof DriveError && error.code !== 'REAUTH') return { ok: false, code: error.code, message: error.message };
    throw error;
  }
}

module.exports = { previewLink, exportFile, isDocument, GOOGLE_EXPORT, checkLinks, resolvePublicDriveUrl, getPublicFileMetadata, getPublicFolderContents, downloadPublicDriveFile, fetchPublicDriveMedia, linkIndex, resolveLink, service, DriveError, SCOPE, configured, authUrl, readState, completeConnection, status, settings, setUseDriveMedia, disconnect, accessToken, request, list, browse, getFile, thumbnail, download, mediaIndex, mediaView, publicView, clientUrl, IMAGE_TYPES, VIDEO_TYPES, resetCaches: () => { cache.clear(); index.clear(); } };
