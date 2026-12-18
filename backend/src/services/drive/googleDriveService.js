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
    useDriveMedia: Boolean(doc?.useDriveMedia), lastError: doc?.lastError || '', connectedAt: doc?.connectedAt || null, ...extra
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
async function request(userId, url, { headers = {}, attempts = 4 } = {}) {
  let token = await accessToken(userId);
  let refreshed = false;
  for (let attempt = 1; ; attempt += 1) {
    let response;
    try { response = await service.deps.fetch(url, { headers: { ...headers, authorization: `Bearer ${token}` } }); }
    catch (error) {
      if (attempt >= attempts) throw new DriveError('Google Drive could not be reached. Try again in a moment.', 'DRIVE_UNAVAILABLE', 503);
      await service.deps.sleep(300 * 2 ** attempt); continue;
    }
    if (response.ok || response.status === 206) return response;
    if (response.status === 401 && !refreshed) { refreshed = true; token = await accessToken(userId, { force: true }); continue; }
    let reason = '';
    if (response.status === 403) { try { reason = (await response.clone().json())?.error?.errors?.[0]?.reason || ''; } catch { /* no reason given */ } }
    const retriable = response.status === 429 || response.status >= 500 || (response.status === 403 && RETRY_REASONS.has(reason));
    if (retriable && attempt < attempts) {
      const wait = Math.min(8000, (Number(response.headers.get('retry-after')) || 0) * 1000 || 400 * 2 ** attempt) + Math.floor(Math.random() * 150);
      await service.deps.sleep(wait); continue;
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

/** One page of files. q is a Drive query; pageSize is capped at 200. */
async function list(userId, { q, pageToken = '', pageSize = 100, orderBy = 'modifiedTime desc' }) {
  const key = `${userId}|${q}|${pageToken}|${pageSize}|${orderBy}`;
  const hit = recall(key);
  if (hit) return hit;
  const params = new URLSearchParams({ q, pageSize: String(Math.min(200, pageSize)), orderBy, fields: `nextPageToken,files(${FILE_FIELDS})`, spaces: 'drive', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true' });
  if (pageToken) params.set('pageToken', pageToken);
  const data = await (await request(userId, `${API}/files?${params}`)).json();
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

async function getFile(userId, fileId) {
  if (!ID.test(String(fileId))) throw new DriveError('That file is not valid.', 'BAD_ID', 400);
  const key = `file|${userId}|${fileId}`;
  const hit = recall(key);
  if (hit) return hit;
  const file = await (await request(userId, `${API}/files/${fileId}?${new URLSearchParams({ fields: FILE_FIELDS, supportsAllDrives: 'true' })}`)).json();
  return remember(key, file);
}

/** The small preview picture Drive keeps for a file (fetched with the user's token and passed on; the link itself is never exposed). */
async function thumbnail(userId, fileId) {
  const file = await getFile(userId, fileId);
  if (!file.thumbnailLink) throw new DriveError('This file has no preview.', 'NO_THUMBNAIL', 404);
  const url = String(file.thumbnailLink).replace(/=s\d+$/, '=s400');
  if (!/^https:\/\/[a-z0-9.-]+\.googleusercontent\.com\//i.test(url)) throw new DriveError('This file has no preview.', 'NO_THUMBNAIL', 404);
  const response = await request(userId, url);
  return { buffer: Buffer.from(await response.arrayBuffer()), contentType: response.headers.get('content-type') || 'image/jpeg' };
}

/**
 * Downloads a file's bytes, refusing early (from the size Drive reports) and while streaming (a size that was wrong). Google-native
 * documents are not media and are refused. Returns { buffer, file }.
 */
async function download(userId, fileId, { maxBytes }) {
  const file = await getFile(userId, fileId);
  if (String(file.mimeType).startsWith('application/vnd.google-apps.')) throw new DriveError('This is a Google document, not a picture or video file.', 'NOT_MEDIA', 415);
  if (Number(file.size) > maxBytes) throw new DriveError(`This file is larger than ${Math.round(maxBytes / 1048576)} MB.`, 'TOO_LARGE', 413);
  const response = await request(userId, `${API}/files/${fileId}?${new URLSearchParams({ alt: 'media', supportsAllDrives: 'true' })}`);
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
  return { buffer: Buffer.concat(chunks), file };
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

module.exports = { service, DriveError, SCOPE, configured, authUrl, readState, completeConnection, status, settings, setUseDriveMedia, disconnect, accessToken, request, list, browse, getFile, thumbnail, download, mediaIndex, mediaView, publicView, clientUrl, IMAGE_TYPES, VIDEO_TYPES, resetCaches: () => { cache.clear(); index.clear(); } };
