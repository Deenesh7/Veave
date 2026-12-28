#!/usr/bin/env node
/**
 * One-off migration for WP2 / F-SEC2. The public website assistant now answers only for a published site whose LIVE version records that
 * it uses the assistant (PublishedSite.assistant, written by every publish). Sites published before that change have no record, so
 * their assistant is off until they are republished. This script fills the record for them from the files that are live right now
 * (the published build on disk), never from the project's draft.
 *
 *   node scripts/backfill-site-assistant.cjs           # dry run: lists what would be recorded
 *   node scripts/backfill-site-assistant.cjs --apply   # writes it
 */
require('../src/config/loadEnv');
const fs = require('fs/promises');
const path = require('path');
const mongoose = require('mongoose');

async function liveFiles(dir) {
  const out = [];
  const walk = async (current) => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (/\.(?:js|mjs|html?)$/i.test(entry.name)) out.push({ path: path.relative(dir, full), content: await fs.readFile(full, 'utf8') });
    }
  };
  await walk(dir);
  return out;
}

(async () => {
  const apply = process.argv.includes('--apply');
  await mongoose.connect(process.env.MONGODB_URI);
  const PublishedSite = require('../src/models/PublishedSite');
  const TemplateSite = require('../src/models/TemplateSite');
  const Project = require('../src/models/Project');
  const storage = require('../src/services/hosting/storage');
  const { factsFromFiles } = require('../src/services/siteAi/siteAiService');
  const sites = await PublishedSite.find({ status: 'published', activeVersion: { $ne: null } }).select('projectId activeVersion assistant slug').lean();
  let changed = 0;
  for (const site of sites) {
    if (site.assistant && site.assistant.version === site.activeVersion) continue;
    let files;
    try { files = await liveFiles(storage.versionDir(site._id, site.activeVersion)); } catch (error) { console.log(`- ${site.slug}: live files not readable (${error.code || error.message}); left off`); continue; }
    const scripts = files.filter((file) => /\.m?js$/i.test(file.path));
    const enabled = scripts.some((file) => /\bVEAVE_AI\b/.test(file.content) && /\.ask\s*\(/.test(file.content));
    const named = (await TemplateSite.findOne({ projectId: site.projectId }).select('name').lean())?.name || (await Project.findById(site.projectId).select('name').lean())?.name;
    // The built bundle is the published code: its readable strings are what visitors can already see.
    const info = enabled ? factsFromFiles(scripts.map((file) => ({ path: `src/pages/${path.basename(file.path)}`, content: file.content })), { name: named, brief: '' }) : { name: '', text: '' };
    const assistant = { enabled, version: site.activeVersion, name: info.name, facts: info.text };
    console.log(`- ${site.slug}: assistant ${enabled ? `ON (${info.text.length} characters of published text)` : 'off (the live code does not ask it)'}`);
    if (apply) {
      // Only while the same version is still live.
      const result = await PublishedSite.updateOne({ _id: site._id, activeVersion: site.activeVersion }, { $set: { assistant } });
      changed += result.modifiedCount;
    }
  }
  console.log(apply ? `\nRecorded the assistant for ${changed} site(s).` : '\nDry run only. Re-run with --apply to record it.');
  await mongoose.disconnect();
})().catch((error) => { console.error(error.message); process.exit(1); });
