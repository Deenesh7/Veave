/**
 * The INSPECT + PLAN phases of a template-site edit, run as a tool-calling agent. The model reads the real code (read-only tools chosen
 * for the kind of task), then records what it intends with `submit_plan`. That plan is shown to the page writer as context and is kept
 * apart from what the writer later changes, so the two can be compared (auditPlan).
 *
 * It does not write anything and it does not widen the task: the scope the existing task engine resolved stays authoritative.
 * Browser research is NOT part of this phase; the plan only says whether external facts are needed, and the existing research
 * pipeline (templateWebResearch) keeps deciding and doing it.
 */
const { ToolRegistry } = require('./toolRegistry');
const { runAgent } = require('./agentOrchestrator');
const { registerCodeInspectionTools, createCodeContext } = require('./codeInspectionTools');

const BASE = ['list_files', 'search_code', 'read_file'];
// Which investigation tools a kind of task is offered. The model chooses among them; it is never made to call any of them.
const TOOLS_BY_LEVEL = {
  element: ['inspect_component', 'find_references'],
  component: ['inspect_component', 'find_references'],
  section: ['inspect_component', 'find_references'],
  page: ['inspect_component', 'inspect_routes', 'inspect_project_structure'],
  'shared-component': ['inspect_component', 'find_references', 'inspect_dependencies'],
  'global-navigation': ['inspect_component', 'inspect_routes', 'find_references', 'inspect_dependencies'],
  'website-wide': ['inspect_project_structure', 'inspect_routes', 'inspect_dependencies', 'inspect_component', 'find_references'],
  'functional-bug-fix': ['inspect_component', 'find_references', 'inspect_routes'],
  responsive: ['inspect_component', 'inspect_project_structure', 'inspect_routes']
};

function toolNamesFor(task) {
  const levels = task?.levels?.length ? task.levels : [task?.level || 'section'];
  const names = new Set(BASE);
  for (const level of levels) for (const name of TOOLS_BY_LEVEL[level] || TOOLS_BY_LEVEL.section) names.add(name);
  names.add('submit_plan');
  return [...names];
}

const PLAN_SCOPES = ['element', 'section', 'page', 'shared-component', 'navigation', 'website', 'functional-bug', 'responsive'];

function systemPrompt({ task, scope, page, limits }) {
  const allowed = scope?.ownedList || [];
  return `You are the investigation step of a website editor. A page writer will change the code AFTER you; you only read it. Use the read-only tools to find out what the owner's request really touches, then call submit_plan.

HOW TO WORK
- Decide yourself which tools you need. A small request about one element needs the file that holds it; a request about the menu needs the menu component, the routes and how it behaves on a phone; a whole-site request needs the structure, the routes, the shared components and the design tokens. Do not call tools you do not need.
- Read a file before you plan to change it. Search for the exact text, class or handler the owner names. Look at who else uses a shared file before you plan to change it.
- Everything you report must come from tool results. Never guess a file, line or route.
- Unrelated sections, pages and wording must stay as they are. Plan the smallest change that fully does what was asked.
- This step never needs the web: say in submit_plan whether the request needs facts from outside the website (needs_external_research); do not look anything up.

THE TASK (already resolved from the request and the code): kind ${task?.level || 'unknown'}; target ${(task?.target?.files || []).join(', ') || `the page ${page?.componentPath || ''}`}; ${task?.impact?.pages?.length ? `reaches ${task.impact.pages.join(', ')}` : 'reaches this page'}.
FILES THE WRITER MAY CHANGE: ${allowed.slice(0, 40).join(', ') || 'the page file'}. Plan changes only inside these files (new files under src/components or src/data are allowed).
BUDGET: at most ${limits.maxTurns} turns and ${limits.maxToolCalls} tool calls; up to ${limits.maxCallsPerTurn} calls per turn. Then call submit_plan.`;
}

/** The submit_plan tool: checks the plan against what was actually read and what the task allows, and pushes back (twice at most). */
function registerPlanTool(registry, { code, scope, state }) {
  registry.register({
    name: 'submit_plan', access: 'read', phases: ['INSPECT', 'PLAN'], terminal: true,
    description: 'Finish the investigation with a plan: what the request means, which files will change and why, which files only need to be read, which routes are affected, and what must be checked afterwards.',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', minLength: 3, maxLength: 600 },
        scope: { type: 'string', enum: PLAN_SCOPES },
        files_to_change: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 30 },
        new_files: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 10 },
        files_to_keep_unchanged: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 30 },
        affected_routes: { type: 'array', items: { type: 'string', maxLength: 120 }, maxItems: 30 },
        steps: { type: 'array', items: { type: 'string', maxLength: 300 }, maxItems: 12 },
        risks: { type: 'array', items: { type: 'string', maxLength: 300 }, maxItems: 8 },
        validation_focus: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 8 },
        needs_external_research: { type: 'boolean' },
        research_reason: { type: 'string', maxLength: 300 }
      },
      required: ['summary', 'scope', 'files_to_change', 'steps']
    },
    normalize(args) {
      const properties = this.parameters.properties;
      const out = { ...args };
      for (const [key, schema] of Object.entries(properties)) {
        let value = out[key];
        if (value === undefined || value === null) continue;
        if (schema.type === 'array') {
          if (typeof value === 'string') value = value.split(/\r?\n|;\s+/).map((item) => item.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, '').trim()).filter(Boolean);
          if (Array.isArray(value)) value = value.slice(0, schema.maxItems || value.length).map((item) => (typeof item === 'string' && schema.items?.maxLength ? item.slice(0, schema.items.maxLength) : item));
        } else if (schema.type === 'string' && typeof value === 'string' && schema.maxLength) value = value.slice(0, schema.maxLength);
        out[key] = value;
      }
      return out;
    },
    handler(plan) {
      const unread = plan.files_to_change.filter((path) => code.byPath.has(path) && !code.read.has(path));
      const missing = plan.files_to_change.filter((path) => !code.byPath.has(path) && !(plan.new_files || []).includes(path));
      const outside = scope?.owned ? plan.files_to_change.filter((path) => code.byPath.has(path) && !scope.owned.has(path)) : [];
      const problems = [];
      if (unread.length) problems.push(`you plan to change ${unread.slice(0, 4).join(', ')} but have not read ${unread.length === 1 ? 'it' : 'them'} yet (read_file or inspect_component first)`);
      if (missing.length) problems.push(`${missing.slice(0, 4).join(', ')} ${missing.length === 1 ? 'does' : 'do'} not exist; list it under new_files if it is new, or use the real path`);
      if (outside.length) problems.push(`${outside.slice(0, 4).join(', ')} ${outside.length === 1 ? 'is' : 'are'} not files this request may change (they stay read-only); plan the change inside the allowed files`);
      state.pushbacks = state.pushbacks || 0;
      if (problems.length && state.pushbacks < 2) {
        state.pushbacks += 1;
        return { error: `The plan is not ready: ${problems.join('; ')}. Fix this and call submit_plan again.`, code: 'PLAN_REJECTED' };
      }
      // After the pushbacks the plan is kept, but what could not be justified is dropped from it: the plan never widens the task.
      const dropped = [...new Set([...missing, ...outside])];
      state.plan = {
        ...plan,
        files_to_change: plan.files_to_change.filter((path) => !dropped.includes(path)),
        needs_external_research: Boolean(plan.needs_external_research),
        unverified: unread, dropped
      };
      return { accepted: true, files_to_change: state.plan.files_to_change, dropped };
    }
  });
}

/** The plan as a block of the page writer's prompt. */
function planBlock(plan, { evidence = [] } = {}) {
  if (!plan) return '';
  const lines = ['INVESTIGATION (a read-only look at the real code, made before editing; it is where to look and what to protect, the files you may change are listed below):'];
  lines.push(`- What the change is: ${plan.summary}`);
  if (plan.files_to_change.length) lines.push(`- Files it will change: ${plan.files_to_change.join(', ')}`);
  if (plan.new_files?.length) lines.push(`- New files: ${plan.new_files.join(', ')}`);
  if (plan.files_to_keep_unchanged?.length) lines.push(`- Must stay exactly as they are: ${plan.files_to_keep_unchanged.join(', ')}`);
  if (plan.affected_routes?.length) lines.push(`- Routes it reaches: ${plan.affected_routes.join(', ')}`);
  if (plan.steps?.length) lines.push(`- Steps:\n${plan.steps.map((step, index) => `  ${index + 1}. ${step}`).join('\n')}`);
  if (plan.risks?.length) lines.push(`- Risks to avoid: ${plan.risks.join('; ')}`);
  if (plan.validation_focus?.length) lines.push(`- Check afterwards: ${plan.validation_focus.join('; ')}`);
  if (evidence.length) lines.push(`- Seen in the code: ${evidence.join('; ')}`);
  return lines.join('\n');
}

/** What was intended against what really changed. A difference is reported, not hidden. */
function auditPlan(plan, changedPaths = []) {
  if (!plan) return null;
  const planned = new Set([...(plan.files_to_change || []), ...(plan.new_files || [])]);
  const changed = new Set(changedPaths);
  return {
    planned: [...planned], changed: [...changed],
    unplanned: [...changed].filter((path) => !planned.has(path)),
    notDone: [...planned].filter((path) => !changed.has(path)),
    matched: [...changed].filter((path) => planned.has(path)).length
  };
}

const enabled = (deps = {}) => {
  if (deps.agentInvestigation !== undefined) return Boolean(deps.agentInvestigation);
  if (String(process.env.TEMPLATE_AGENT_INVESTIGATION || 'on').toLowerCase() === 'off') return false;
  // Tests (and callers) that supply their own writer model run without a live investigation unless they ask for it.
  return !deps.callModel;
};

/** The facts a reader of the log needs from the run, small enough to store with the job. */
function summarizeRun(run, plan, tools) {
  return {
    status: run.status, turns: run.turns, toolCalls: run.toolCalls, tokens: run.usage.totalTokens, tools,
    log: run.history.filter((item) => item.type === 'tool').slice(0, 40).map((item) => ({ tool: item.tool, args: item.args, ok: item.ok, ms: item.ms })),
    plan: plan ? { summary: plan.summary, scope: plan.scope, files: plan.files_to_change, newFiles: plan.new_files || [], routes: plan.affected_routes || [], needsResearch: plan.needs_external_research, dropped: plan.dropped || [], unverified: plan.unverified || [] } : null
  };
}

/**
 * @returns {{ plan, block, summary }|null} null when no plan came out (the page writer then works exactly as before).
 */
async function investigate({ service, model, instruction, task, scope, page, pages, files, signal, onEvent, budgets = {}, sleep }) {
  const registry = new ToolRegistry();
  const code = createCodeContext({ files, pages });
  const state = {};
  registerCodeInspectionTools(registry, code);
  registerPlanTool(registry, { code, scope, state });
  const names = toolNamesFor(task);
  const limits = { maxTurns: 6, maxToolCalls: 16, maxCallsPerTurn: 4, maxResultChars: 6000, maxTotalTokens: 60000, totalTimeoutMs: 120000, turnTimeoutMs: 60000, ...budgets };
  const messages = [
    { role: 'system', content: systemPrompt({ task, scope, page, limits: { ...limits } }) },
    { role: 'user', content: `The owner's request for the "${page.name}" page (route ${page.route}, file ${page.componentPath}):\n\n${String(instruction).slice(0, 4000)}\n\nInvestigate, then call submit_plan.` }
  ];
  const run = await runAgent({ service, registry, phase: 'INSPECT', access: ['read'], names, messages, terminal: 'submit_plan', model, budgets: limits, signal, onEvent, ...(sleep ? { sleep } : {}) });
  const plan = state.plan || null;
  return { plan, block: planBlock(plan), summary: summarizeRun(run, plan, names), run, filesRead: [...code.read] };
}

module.exports = { investigate, toolNamesFor, planBlock, auditPlan, enabled, registerPlanTool, PLAN_SCOPES, TOOLS_BY_LEVEL };
