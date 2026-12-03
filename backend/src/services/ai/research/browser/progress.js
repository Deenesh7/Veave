/**
 * The research progress shown to the user. Every state change comes from something that really happened in the job (a tool call that
 * ran, a stage the orchestrator reached); nothing is timed or simulated. Stages that were never needed are marked "skipped", not "done".
 */
const STAGES = [
  { id: 'understand', label: 'Planning research' },
  { id: 'launch', label: 'Launching Chromium' },
  { id: 'search', label: 'Searching official sources' },
  { id: 'official', label: 'Finding official website' },
  { id: 'explore', label: 'Exploring additional pages' },
  { id: 'collect', label: 'Extracting institutional information' },
  { id: 'verify', label: 'Verifying facts' },
  { id: 'images', label: 'Discovering images' },
  { id: 'validate_images', label: 'Validating image relevance' },
  { id: 'organize', label: 'Organizing content' },
  { id: 'map', label: 'Mapping content to website pages' },
  { id: 'preview', label: 'Preparing Image Research Preview' },
  { id: 'approval', label: 'Waiting for image approval' },
  { id: 'structure', label: 'Planning page layouts' },
  { id: 'generate', label: 'Generating React components' },
  { id: 'validate', label: 'Validating the website' },
  { id: 'complete', label: 'Completing website' }
];

class ResearchProgress {
  constructor({ persist = async () => {}, label = null } = {}) {
    this.persist = persist;
    this.stages = STAGES.map((stage) => ({ ...stage, status: 'pending', detail: '' }));
    this.url = '';
    this.label = label;
    this.timer = null;
    this.dirty = false;
  }

  get(id) { return this.stages.find((stage) => stage.id === id); }

  /** The stage is running (or running again); `detail` is a real counter or the current action. */
  begin(id, detail) {
    const stage = this.get(id);
    if (!stage) return;
    if (stage.status !== 'active') stage.status = 'active';
    if (detail !== undefined) stage.detail = detail;
    this.flush();
  }

  detail(id, detail) { const stage = this.get(id); if (stage) { stage.detail = detail; this.flush(); } }

  complete(id, detail) {
    const stage = this.get(id);
    if (!stage || stage.status === 'done') return;
    stage.status = 'done';
    if (detail !== undefined) stage.detail = detail;
    this.flush(true);
  }

  skip(id, detail = 'not needed') {
    const stage = this.get(id);
    if (stage && stage.status === 'pending') { stage.status = 'skipped'; stage.detail = detail; this.flush(true); }
  }

  fail(id, detail) { const stage = this.get(id); if (stage) { stage.status = 'failed'; stage.detail = detail || ''; this.flush(true); } }

  /** Everything the agent started is done when it finishes; whatever it never started was not needed. */
  settleResearch() {
    for (const id of ['understand', 'launch', 'search', 'official', 'explore', 'collect', 'verify', 'images', 'validate_images', 'organize', 'map']) {
      const stage = this.get(id);
      if (stage.status === 'active') stage.status = 'done';
      else if (stage.status === 'pending') { stage.status = 'skipped'; stage.detail = stage.detail || 'not needed'; }
    }
    this.flush(true);
  }

  snapshot() { return { url: this.url, label: this.label, stages: this.stages.map(({ id, label, status, detail }) => ({ id, label, status, detail })) }; }

  /** Writes are coalesced so a burst of browser events is one database write. */
  flush(now = false) {
    this.dirty = true;
    if (now) { clearTimeout(this.timer); this.timer = null; this.write(); return; }
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.write(); }, 600);
    this.timer.unref?.();
  }

  write() {
    if (!this.dirty) return;
    this.dirty = false;
    Promise.resolve(this.persist(this.snapshot())).catch(() => {});
  }
}

module.exports = { ResearchProgress, STAGES };
