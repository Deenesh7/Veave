#!/usr/bin/env node
/**
 * Recovery policy for legacy projects that have no owner (userId: null, created before projects needed an account). Nobody can
 * open such a project through the app (only the root administrator), so the operator gives each one an owner explicitly.
 *
 *   node scripts/claim-projects.cjs you@example.com --list                          # lists every ownerless project, changes nothing
 *   node scripts/claim-projects.cjs you@example.com --project <id> [--project <id>]  # dry run for the named projects
 *   node scripts/claim-projects.cjs you@example.com --project <id> --apply           # assigns them
 *   node scripts/claim-projects.cjs you@example.com --all [--apply]                  # every ownerless project (only when they are all that person's)
 *
 * Projects are never assigned without naming them or passing --all: handing other people's legacy work to one account by
 * default would be a data leak.
 */
require('../src/config/loadEnv');
const mongoose = require('mongoose');

(async () => {
  const args = process.argv.slice(2);
  const email = args[0];
  const flag = args.includes('--apply') ? '--apply' : null;
  const named = args.flatMap((arg, i) => (arg === '--project' && args[i + 1] ? [args[i + 1]] : []));
  const listOnly = args.includes('--list');
  if (!email || email.startsWith('--') || (!listOnly && !named.length && !args.includes('--all'))) {
    console.error('Usage: node scripts/claim-projects.cjs <account-email> (--list | --project <id>... | --all) [--apply]');
    process.exit(1);
  }
  if (named.some((id) => !mongoose.isValidObjectId(id))) { console.error('Every --project must be a project id.'); process.exit(1); }
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const user = await db.collection('users').findOne({ email: email.toLowerCase() });
  if (!user) { console.error(`No account with email ${email}`); process.exit(1); }
  const unowned = { $or: [{ userId: null }, { userId: { $exists: false } }] };
  const filter = named.length ? { $and: [unowned, { _id: { $in: named.map((id) => new mongoose.Types.ObjectId(id)) } }] } : unowned;
  const projects = await db.collection('projects').find(filter).project({ name: 1, createdAt: 1 }).toArray();
  if (named.length && projects.length !== named.length) console.warn(`${named.length - projects.length} named project(s) do not exist or already have an owner; they are left alone.`);
  console.log(`${projects.length} unowned project(s)${listOnly ? '' : ` -> ${user.email}`}`);
  projects.forEach((p) => console.log(`  - ${p.name} (${p._id})`));
  if (listOnly) { /* listing only */ }
  else if (flag !== '--apply') { console.log('\nDry run only. Re-run with --apply to assign them.'); }
  else {
    const ids = projects.map((p) => p._id);
    // The filter repeats "still ownerless", so a project that got an owner in the meantime is never taken over.
    const a = await db.collection('projects').updateMany({ _id: { $in: ids }, ...unowned }, { $set: { userId: user._id, createdBy: user._id } });
    const b = await db.collection('projectfiles').updateMany({ projectId: { $in: ids }, ...unowned }, { $set: { userId: user._id } });
    console.log(`\nAssigned ${a.modifiedCount} project(s) and ${b.modifiedCount} file record(s).`);
  }
  await mongoose.disconnect();
})().catch((error) => { console.error(error.message); process.exit(1); });
