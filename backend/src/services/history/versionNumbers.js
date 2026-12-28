/**
 * Named project versions (ProjectVersion) with reliable numbers. The number used to be countDocuments() + 1, which two concurrent saves
 * both took (the unique { projectId, version } index then refused one, and the error was swallowed), and which collided for ever once
 * any version had been deleted. The next number is now one above the highest existing one; when a concurrent save took it first, the
 * unique index refuses this insert and the next number is tried (no existing version is ever overwritten).
 */
const ProjectVersion = require('../../models/ProjectVersion');

// Each refused attempt means another save just took a number, so this bounds the wait under heavy concurrency, not a policy.
const NUMBER_ATTEMPTS = 25;

async function nextNumber(projectId) {
  const last = await ProjectVersion.findOne({ projectId }).sort({ version: -1 }).select('version').lean();
  return (last?.version || 0) + 1;
}

/** Creates one ProjectVersion with the next free number. `label` defaults to "<prefix> v<number>". */
async function createVersion({ projectId, userId = null, label = null, prefix = 'Version', files, dependencies, extra = {} }) {
  let lastError = null;
  for (let attempt = 0; attempt < NUMBER_ATTEMPTS; attempt += 1) {
    const version = await nextNumber(projectId);
    try {
      return await ProjectVersion.create({ projectId, userId, version, label: label || `${prefix} v${version}`, files, dependencies, ...extra });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

module.exports = { createVersion, nextNumber };
