/**
 * Adapters that put the EXISTING specialist tools into the shared registry. Nothing is re-implemented here:
 *  - research: the browser research toolbox (research/browser/tools.js) is registered as it is, handler for handler;
 *  - execution: the page generator's own functions (apply, build, test, browser test, console log) are registered when the caller
 *    supplies them. A tool whose executor is not supplied is NOT registered, so the model is never offered a tool that cannot run.
 * There is deliberately no shell or arbitrary-command tool.
 */
const aiProtocol = require('../../ai/aiProtocol');

const RESEARCH_TOOLS = ['search_web', 'open_page', 'extract_content', 'get_internal_links', 'navigate_to_page', 'discover_images', 'inspect_image', 'capture_screenshot', 'save_finding', 'select_image', 'finish_research'];

/** @param toolbox the result of createToolbox(ctx) of the browser research module ({ handlers, definitions }) */
function registerResearchTools(registry, toolbox) {
  for (const definition of toolbox.definitions) {
    const { name, description, parameters } = definition.function;
    if (!RESEARCH_TOOLS.includes(name) || registry.has(name)) continue;
    registry.register({
      name, description, parameters: { additionalProperties: true, ...parameters }, access: 'research', phases: ['RESEARCH'],
      terminal: name === 'finish_research', maxResultChars: 12000, timeoutMs: 90000, handler: (args) => toolbox.handlers[name](args)
    });
  }
  return registry;
}

const DESTRUCTIVE = new Set(['delete', 'rename']);
/** A change that removes or renames files, or reaches many files, is high-impact and needs the owner's approval. */
function changeApproval(args, ctx = {}) {
  const operations = Array.isArray(args.files) ? args.files : [];
  const destructive = operations.filter((item) => DESTRUCTIVE.has(String(item.operation || '').toLowerCase()));
  if (destructive.length) return `it would ${destructive.map((item) => `${item.operation} ${item.path}`).slice(0, 3).join(', ')}`;
  const limit = Number(ctx.maxFilesWithoutApproval) || 12;
  if (operations.length > limit) return `it changes ${operations.length} files (more than ${limit})`;
  return '';
}

/** @param executors { apply_project_changes, run_build, run_tests, run_browser_test, get_console_errors }: async (args, ctx) => result */
function registerExecutionTools(registry, executors = {}) {
  const defs = {
    apply_project_changes: { ...aiProtocol.FILE_OPERATIONS_TOOL.function, access: 'write', phases: ['EXECUTE', 'REPAIR'], approval: changeApproval, parameters: { ...aiProtocol.FILE_OPERATIONS_TOOL.function.parameters, additionalProperties: true } },
    run_build: { description: 'Build the website with the production build and report the errors, if any.', access: 'exec', phases: ['VALIDATE', 'REPAIR'], parameters: { type: 'object', properties: {} } },
    run_tests: { description: 'Run the checks that apply to this kind of change (imports, exports, unrelated files unchanged, handlers kept) and report the problems.', access: 'exec', phases: ['VALIDATE', 'REPAIR'], parameters: { type: 'object', properties: {} } },
    run_browser_test: { description: 'Open the affected routes in a real browser (desktop and phone) and report page errors, missing assets and failed behaviour checks.', access: 'exec', phases: ['VALIDATE', 'REPAIR'], parameters: { type: 'object', properties: { routes: { type: 'array', items: { type: 'string' }, maxItems: 12 } } } },
    get_console_errors: { description: 'The browser console errors and failed requests seen in the last browser test.', access: 'exec', phases: ['VALIDATE', 'REPAIR'], parameters: { type: 'object', properties: {} } }
  };
  for (const [name, def] of Object.entries(defs)) {
    if (typeof executors[name] !== 'function' || registry.has(name)) continue;
    registry.register({ name, ...def, timeoutMs: name === 'run_build' || name === 'run_browser_test' ? 600000 : 60000, maxResultChars: 10000, handler: (args, ctx) => executors[name](args, ctx) });
  }
  return registry;
}

module.exports = { registerResearchTools, registerExecutionTools, changeApproval, RESEARCH_TOOLS };
