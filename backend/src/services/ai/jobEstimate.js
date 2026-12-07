/**
 * How long a job usually takes, shown to the user as a range: the expected time up to the expected time plus a buffer.
 * Times are seconds and can be tuned with JOB_ESTIMATE_SCALE (1 = as written) and JOB_ESTIMATE_BUFFER (default 0.5 = +50%).
 */
const BASE = {
  generate: { fixed: 150, perPage: 40 },
  template: { fixed: 120, perPage: 30 },
  screenshot: { fixed: 150, perPage: 30 },
  modify: { fixed: 75, perPage: 0 },
  clone: { fixed: 150, perPage: 90 },
  'page-regenerate': { fixed: 120, perPage: 0 },
  'site-customize': { fixed: 60, perPage: 110 }
};

const number = (value, fallback) => (Number.isFinite(Number.parseFloat(value)) ? Number.parseFloat(value) : fallback);

/** @param kind a key of BASE   @param pages how many pages the job writes (when known) */
function estimate(kind, { pages = 0 } = {}) {
  const rule = BASE[kind] || BASE.generate;
  const scale = number(process.env.JOB_ESTIMATE_SCALE, 1);
  const buffer = Math.max(0, number(process.env.JOB_ESTIMATE_BUFFER, 0.5));
  const expected = Math.round((rule.fixed + rule.perPage * Math.max(0, pages)) * scale);
  return { kind, expectedSeconds: expected, maxSeconds: Math.round(expected * (1 + buffer)), bufferPercent: Math.round(buffer * 100) };
}

/** The estimate of a background-generation job (create, modify, screenshot, clone, or a template start). */
function forGenerationJob(job) {
  const type = job?.type || 'generate';
  const plan = job?.approval?.plan;
  const pages = Number(plan?.pageCount) || Number(job?.payload?.pages) || (type === 'clone' ? 5 : type === 'generate' ? 3 : 0);
  const kind = job?.payload?.templateId && type === 'generate' ? 'template' : type;
  const base = estimate(kind, { pages });
  // A clone plan states its own estimate once it is made: use it when it is longer than the generic one.
  const planned = Number(plan?.estimatedMinutes) * 60;
  if (type === 'clone' && planned > base.expectedSeconds) return { ...base, expectedSeconds: planned, maxSeconds: Math.round(planned * (1 + base.bufferPercent / 100)) };
  return base;
}

/** The estimate of a template-workspace job (one page, or the whole website). */
function forTemplateJob(job) {
  if (job?.type === 'site-customize') return estimate('site-customize', { pages: Array.isArray(job.plan) ? job.plan.length : 4 });
  return estimate('page-regenerate');
}

module.exports = { estimate, forGenerationJob, forTemplateJob };
