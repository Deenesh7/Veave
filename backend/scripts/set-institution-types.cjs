#!/usr/bin/env node
/**
 * Sets the institution type (University, School, Department, College, Research) on stored templates, used by the New site filter.
 *   node scripts/set-institution-types.cjs                              # dry run on the development database
 *   node scripts/set-institution-types.cjs --apply                      # writes
 *   NODE_ENV=production node scripts/set-institution-types.cjs --apply  # the production database
 * Restart the server afterwards: templates are read at startup.
 */
require('../src/config/loadEnv');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const TemplateDefinition = require('../src/models/TemplateDefinition');

const TYPES = {
  'university-aldermere-001': 'University',
  'university-northforge-001': 'University',
  'university-elmsworth-001': 'University',
  'aldermere-university-001': 'University',
  'lumen-academy-001': 'School'
};

(async () => {
  const apply = process.argv.includes('--apply');
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
  console.log(`Database: ${mongoose.connection.host}:${mongoose.connection.port}/${mongoose.connection.name}`);
  for (const doc of await TemplateDefinition.find({ templateId: { $in: Object.keys(TYPES) } })) {
    const institutionType = TYPES[doc.templateId];
    if (doc.manifest.institutionType === institutionType) { console.log(`same    ${doc.templateId}@${doc.version} ${institutionType}`); continue; }
    console.log(`set     ${doc.templateId}@${doc.version} ${institutionType}`);
    if (!apply) continue;
    doc.manifest = { ...doc.manifest, institutionType };
    // Same fingerprint as the importer, so the production sync sees that the template changed.
    doc.contentHash = crypto.createHash('sha256').update(JSON.stringify([doc.manifest, doc.files.map(({ path, content }) => ({ path, content })), doc.assets.map((asset) => asset.blob.sha256)])).digest('hex');
    doc.markModified('manifest');
    await doc.save();
  }
  if (!apply) console.log('DRY RUN: nothing was written. Re-run with --apply.');
  await mongoose.disconnect();
})().catch((error) => { console.error(error.message); process.exit(1); });
