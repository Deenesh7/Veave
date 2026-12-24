/**
 * The stages of a page or section rewrite, read from the steps the job really went through (job.timeline: { state, step, phase, at },
 * written by the server as each step starts). Nothing here is simulated: a stage is "done" only when the job has moved on from it to
 * another stage, "active" while the job's latest step belongs to it, "skipped" when the job went past it without needing it (no web
 * research for a simple edit), and "pending" until then. No percentage is shown.
 */

export const STAGES = [
  { id: 'understand', label: 'Understanding your instructions' },
  { id: 'research', label: 'Researching relevant information' },
  { id: 'prepare', label: 'Preparing page content' },
  { id: 'generate', label: 'Generating the updated design' },
  { id: 'validate', label: 'Validating the result' },
  { id: 'apply', label: 'Applying changes' }
];

const TERMINAL = ['completed', 'failed', 'cancelled'];
const UNDERSTAND = /^(Requirements identified|Understanding what you asked|Inspecting the website|Finding what you mean|Checking what the change reaches|Reading the code this change touches)/;
const RESEARCH = /^(Searching the web|Researching)/;
const PREPARE = /^(Creating the pictures|Creating pictures|Pictures ready|Planning the change|Adding selected media|Checking the page with its new pictures)/;

/** The stage one real step belongs to, or null (a step that says nothing about the stage: queued, starting, the job's own notes). */
export function stageOfStep(entry) {
  const state = String(entry?.state || '');
  const step = String(entry?.step || '');
  const phase = String(entry?.phase || '');
  if (state === 'committing') return 'apply';
  if (state === 'validating' || /^Fixing a build/.test(step)) return 'validate';
  // The writer's own steps carry the EDITING phase ("Writing the page", "Fixing 3 problem(s), attempt 1"); the job's earlier
  // "Writing the page" (before the pictures and the research) has none and is not the writing itself.
  if (phase === 'EDITING' || /^Improving the result/.test(step)) return 'generate';
  if (RESEARCH.test(step)) return 'research';
  if (PREPARE.test(step) || phase === 'PLANNING') return 'prepare';
  if (UNDERSTAND.test(step) || ['UNDERSTANDING', 'INSPECTING', 'TARGET_RESOLUTION', 'DEPENDENCY_ANALYSIS'].includes(phase)) return 'understand';
  return null;
}

/**
 * { stages: [{ id, label, status }], active: id | null, detail } for a job. `detail` is the server's own words for what it is doing now.
 */
export function stagesOf(job) {
  const steps = (Array.isArray(job?.timeline) ? job.timeline : []).map(stageOfStep);
  const seen = new Set(steps.filter(Boolean));
  const status = String(job?.status || '');
  const running = !TERMINAL.includes(status);
  const latest = [...steps].reverse().find(Boolean) || null;
  // The stage the job is in now: its latest step's (a status the timeline has not caught up with yet counts too).
  let active = latest;
  if (status === 'committing') active = 'apply';
  else if (status === 'validating' && active !== 'validate') active = 'validate';
  if (active) seen.add(active);
  const order = STAGES.map((stage) => stage.id);
  const furthest = Math.max(-1, ...[...seen].map((id) => order.indexOf(id)));
  const now = active ? order.indexOf(active) : -1;
  // The job's real steps do not follow this list strictly (the pictures are made before the web research, between the understanding
  // steps). So a stage is ticked only when the job is now in a stage BELOW it: one that was begun but is still to be finished (the
  // pictures are ready, the planning is still to come) is not ticked. Research always comes before the writing, so a stage is "not
  // needed" only once the writing has begun, never while it may still run.
  const passedWriting = furthest >= order.indexOf('generate');
  const stages = STAGES.map((stage, index) => {
    let state = 'pending';
    if (status === 'completed') state = seen.has(stage.id) ? 'done' : 'skipped';
    else if (!running) {
      if (stage.id === active) state = status === 'failed' ? 'failed' : 'done';
      else if (index < now) state = seen.has(stage.id) ? 'done' : (passedWriting ? 'skipped' : 'pending');
      else state = 'pending';
    } else if (stage.id === active) state = 'active';
    else if (index < now) state = seen.has(stage.id) ? 'done' : (passedWriting ? 'skipped' : 'pending');
    return { ...stage, status: state };
  });
  // A stopped job ends in the stage it was in: that one is not "done".
  if (status === 'cancelled' && active) stages.forEach((stage) => { if (stage.id === active) stage.status = 'stopped'; });
  const detail = running ? String(job?.stepName && !/^(Queued|Starting|Resuming)$/.test(job.stepName) ? job.stepName : (status === 'queued' ? 'Waiting to start' : 'Starting')) : '';
  return { stages, active: running ? active : null, detail };
}

/** What the job is for: a section of a page, or a whole page. */
export function kindOf(job, focusName = '') {
  return String(focusName || job?.focusSection || '').trim() ? 'section' : 'page';
}

/** Title and description for the dialog, from the job's real state and what it is doing now. */
export function wordingOf(job, { focusName = '' } = {}) {
  const kind = kindOf(job, focusName);
  const status = String(job?.status || '');
  const target = kind === 'section' ? 'section' : 'page';
  if (status === 'completed') {
    const partial = Boolean(job?.outcome) && job.outcome.state && job.outcome.state !== 'COMPLETED';
    return partial
      ? { title: `Your ${target} is updated`, description: 'The update was applied, but some of what you asked for could not be done (see below).' }
      : { title: `Your ${target} is ready!`, description: 'Your updated content has been generated and successfully applied.' };
  }
  if (status === 'failed') return { title: "We couldn't complete the update.", description: 'Your previous page is unchanged.' };
  if (status === 'cancelled') return { title: 'The update was cancelled', description: 'Nothing was changed: your page is exactly as it was.' };
  const { active } = stagesOf(job);
  const now = {
    understand: 'Reading your instructions and the parts of the page they concern.',
    research: 'Researching information from reliable sources for your content.',
    prepare: 'Planning the content and preparing images and layouts.',
    generate: kind === 'section' ? 'Rewriting the section to match your instructions.' : 'Writing the updated page to match your instructions.',
    validate: 'Checking the result: building the page and testing it in a browser.',
    apply: 'Saving the new version of your page.'
  }[active];
  return {
    title: `Your ${target} is being updated`,
    description: `${now ? `${now} ` : ''}We're researching, refining and rebuilding your content to match your instructions. This may take a few minutes. You can continue working elsewhere while we process your request.`
  };
}

/** "2 min 5 s" since the job was created (real elapsed time, not an estimate of what is left). */
export function elapsed(startedAt, now = Date.now()) {
  const start = new Date(startedAt || 0).getTime();
  if (!start) return '';
  const seconds = Math.max(0, Math.round((now - start) / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}
