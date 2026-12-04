#!/usr/bin/env node
/**
 * Makes the production template definitions match the local ones.
 *   node scripts/sync-templates-to-prod.cjs           # dry run: prints the plan, writes nothing
 *   node scripts/sync-templates-to-prod.cjs --apply   # copies missing images in S3, then writes the definitions
 * Rules: every local template is added / updated in production (image references moved from the dev S3 prefix to the production one);
 * a production-only template is deleted ONLY when no website (TemplateSite) was created from it.
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { S3Client, HeadObjectCommand, CopyObjectCommand } = require('@aws-sdk/client-s3');

const apply = process.argv.includes('--apply');
const read = (file) => require('dotenv').parse(fs.readFileSync(path.resolve(__dirname, '..', file)));
const dev = read('.env.development');
const prod = read('.env.production');
const s3 = new S3Client({ region: prod.S3_REGION, credentials: { accessKeyId: prod.AWS_ACCESS_KEY_ID, secretAccessKey: prod.AWS_SECRET_ACCESS_KEY } });
const Bucket = prod.S3_BUCKET;
const from = dev.S3_PREFIX;
const to = prod.S3_PREFIX;
if (dev.S3_BUCKET !== Bucket) throw new Error('Local and production use different buckets; this script assumes one bucket.');

const exists = (Key) => s3.send(new HeadObjectCommand({ Bucket, Key })).then(() => true, (e) => { if (e.$metadata?.httpStatusCode === 404 || e.name === 'NotFound') return false; throw e; });
const blobsOf = (d) => [...(d.assets || []).map((a) => a.blob), d.preview?.blob, ...(d.gallery || []).map((g) => g.blob)].filter(Boolean);
const move = (blob) => (blob.key?.startsWith(`${from}/`) ? { ...blob, key: `${to}/${blob.key.slice(from.length + 1)}` } : blob);
const rewrite = (d) => ({ ...d, assets: (d.assets || []).map((a) => ({ ...a, blob: move(a.blob) })), preview: d.preview ? { ...d.preview, blob: move(d.preview.blob) } : d.preview, gallery: (d.gallery || []).map((g) => ({ ...g, blob: move(g.blob) })) });

(async () => {
  const local = await mongoose.createConnection(dev.MONGODB_URI, { serverSelectionTimeoutMS: 8000 }).asPromise();
  const live = await mongoose.createConnection(prod.MONGODB_URI, { serverSelectionTimeoutMS: 8000 }).asPromise();
  const L = await local.db.collection('templatedefinitions').find({}).toArray();
  const P = await live.db.collection('templatedefinitions').find({}).toArray();
  const sites = await live.db.collection('templatesites').aggregate([{ $group: { _id: '$templateId', n: { $sum: 1 } } }]).toArray();
  const used = new Map(sites.map((s) => [s._id, s.n]));
  const key = (d) => `${d.templateId}@${d.version}`;
  const prodBy = new Map(P.map((d) => [key(d), d]));
  const localKeys = new Set(L.map(key));

  const plan = { add: [], update: [], same: [], keep: [], remove: [] };
  for (const d of L) { const p = prodBy.get(key(d)); (!p ? plan.add : p.contentHash === d.contentHash ? plan.same : plan.update).push(d); }
  for (const p of P.filter((d) => !localKeys.has(key(d)))) (used.get(p.templateId) ? plan.keep : plan.remove).push(p);
  for (const [name, list] of Object.entries(plan)) console.log(name.padEnd(7), list.map((d) => `${d.templateId}${used.get(d.templateId) ? `(${used.get(d.templateId)} sites)` : ''}`).join(', ') || '-');

  const missing = [];
  for (const d of [...plan.add, ...plan.update]) {
    const seen = new Set();
    for (const b of blobsOf(d)) {
      if (!b.key || seen.has(b.key)) continue;
      seen.add(b.key);
      const target = move(b).key;
      if (!(await exists(target))) missing.push({ source: b.key, target, template: d.templateId });
    }
  }
  console.log(`images to copy into the production folder: ${missing.length}`);
  if (!apply) { console.log('DRY RUN: nothing was written. Re-run with --apply.'); process.exit(0); }

  for (const m of missing) {
    await s3.send(new CopyObjectCommand({ Bucket, Key: m.target, CopySource: `${Bucket}/${m.source}`, ServerSideEncryption: 'AES256' }));
    if (!(await exists(m.target))) throw new Error(`Copy failed: ${m.target}`);
  }
  console.log(`copied ${missing.length} image(s)`);
  const col = live.db.collection('templatedefinitions');
  for (const d of plan.add) { const { _id, createdBy, ...rest } = rewrite(d); await col.insertOne({ ...rest, createdBy: null }); console.log('added', d.templateId); }
  for (const d of plan.update) { const { _id, createdBy, ...rest } = rewrite(d); await col.updateOne({ _id: prodBy.get(key(d))._id }, { $set: rest }); console.log('updated', d.templateId); }
  for (const p of plan.remove) {
    if (await live.db.collection('templatesites').countDocuments({ templateId: p.templateId })) { console.log('SKIPPED (has sites)', p.templateId); continue; }
    await col.deleteOne({ _id: p._id }); console.log('removed', p.templateId);
  }
  console.log('production now has', await col.countDocuments(), 'template definitions');
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
