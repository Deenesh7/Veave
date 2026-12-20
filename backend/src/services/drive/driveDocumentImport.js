/**
 * Documents (PDF, Word, PowerPoint, Excel, and Google Docs / Slides / Sheets exported to those) behind the Google Drive links an owner pasted:
 * each is downloaded with the same access the link was opened with (public first, then the connected account) and handed to the site's
 * existing document reader (documentService.ingest), so it appears in the owner's Documents list to review and use, exactly like an uploaded
 * file. Pictures and videos of the same links are NOT handled here: the website generation reads those (driveMediaProvider).
 */
const drive = require('./googleDriveService');
const { extractDriveLinks } = require('./driveLinks');
const { ValidationError } = require('../../utils/errors');
const documentCommon = require('../templateSites/documents/common');

/**
 * @returns {Promise<{ imported: Array, problems: Array, counts: object }>} imported: [{ id, name, reused }]; problems: what could not be read or imported, with the reason.
 */
async function importLinkDocuments({ user, userId, siteId, text, only = null, deps = {} }) {
  const links = extractDriveLinks(text);
  if (!links.length) throw new ValidationError('There is no Google Drive link to import.');
  const documents = deps.documents || require('../templateSites/documents/documentService');
  const found = await drive.linkIndex(userId, links, { documents: true });
  const imported = []; const problems = [...found.problems];
  const maxBytes = documentCommon.MAX_BYTES;
  for (const doc of found.documents) {
    if (only && !only.includes(doc.id)) continue; // the owner ticked only some of the documents
    const access = doc.access === 'public' ? { anonymous: true } : null;
    try {
      let buffer; let name = doc.name;
      if (drive.GOOGLE_EXPORT[doc.mimeType]) ({ buffer, name } = await drive.exportFile(userId, doc.id, { maxBytes: Math.min(maxBytes, 10 * 1024 * 1024), access }));
      else ({ buffer } = await drive.download(userId, doc.id, { maxBytes, access }));
      const result = await documents.ingest({ user, siteId, buffer, name, source: { type: 'drive', fileId: doc.id } });
      imported.push({ id: result.document?.id || result.document?._id || null, name, reused: Boolean(result.reused) });
    } catch (error) {
      if (['REAUTH', 'NOT_CONNECTED'].includes(error.code)) throw error;
      problems.push({ id: doc.id, code: error.code || 'IMPORT_FAILED', message: `"${doc.name}" could not be imported: ${error.message}` });
    }
  }
  if (!imported.length && !problems.length) {
    problems.push({ id: '', code: 'NO_DOCUMENTS', message: found.stats.images || found.stats.videos ? `These links hold ${found.stats.images + found.stats.videos} picture${found.stats.images + found.stats.videos === 1 ? '' : 's'} or video${found.stats.images + found.stats.videos === 1 ? '' : 's'} but no documents. Pictures are used when the website is generated.` : 'No PDF, Word, PowerPoint, Excel or Google document was found in these links.' });
  }
  return { imported, problems, counts: { documents: found.stats.documents, images: found.stats.images, videos: found.stats.videos, folders: found.stats.folders, truncated: Boolean(found.truncated) } };
}

module.exports = { importLinkDocuments };
