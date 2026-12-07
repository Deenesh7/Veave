/**
 * The only place the generation job (ai/jobManager) touches a PDF-to-website project. The job asks for its build here; the build is made
 * from the APPROVED plan only, and a job whose project is not approved (or is not the job owner's) never starts writing.
 */
const DocumentProject = require('../../models/DocumentProject');
const service = require('./documentProjectService');
const contentIndex = require('./contentIndex');
const adapter = require('./generationAdapter');

async function prepare(job, deps = {}) {
  const project = await DocumentProject.findOne({ _id: job.documentProjectId, deletedAt: null });
  if (!project || !job.userId || String(project.userId) !== String(job.userId)) {
    throw Object.assign(new Error('The PDF-to-website project of this job was not found.'), { code: 'DOCUMENT_PROJECT_NOT_FOUND' });
  }
  service.assertApproved(project); // the same gate the owner's request passed; checked again here so nothing can start without it
  if (project.approvedHash !== job.payload?.approvedHash) {
    throw Object.assign(new Error('The approved plan changed after this generation was requested. Approve the plan again.'), { code: 'PLAN_NOT_APPROVED' });
  }
  const index = await contentIndex.build(project._id);
  const build = await adapter.build({ project, index, deps });
  return { ...build, projectRecordId: String(project._id), index };
}

module.exports = { prepare };
