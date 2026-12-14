/**
 * The shared model/tool loop. It owns what every agent needs and nobody should re-implement: sending only the permitted tool
 * definitions, processing `tool_calls`, validating arguments, enforcing permissions and approvals, running handlers with a timeout,
 * returning bounded results to the model, repeating until the task is complete or a budget ends it, retrying transient model failures,
 * honouring cancellation, and keeping an auditable history. It talks to the model only through the given service
 * (openrouterService.generateCompletion), so provider handling, usage logging and context trimming stay in one place.
 *
 * It does not decide WHAT the agent does: the phase, the tools and the prompts come from the caller.
 */
const { isTransientError } = require('../../ai/jobSupport/retry');

const DEFAULT_BUDGETS = {
  maxTurns: 8,
  maxToolCalls: 24,
  maxCallsPerTurn: 4,
  maxResultChars: 8000,
  maxTotalTokens: 120000,
  maxTokensPerTurn: 2500,
  turnTimeoutMs: 90000,
  toolTimeoutMs: 30000,
  totalTimeoutMs: 240000,
  retries: 2,
  maxConsecutiveToolErrors: 6,
  keepFullResults: 6
};

const abortError = () => Object.assign(new Error('The agent run was cancelled.'), { name: 'AbortError', code: 'ABORT_ERR' });
const sleepFor = (ms, signal) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); signal?.addEventListener?.('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max)}...[result truncated at ${max} characters; ask for a narrower slice]` : text;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out after ${ms} ms.`), { code: 'TOOL_TIMEOUT' })), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Older tool results shrink so a long run keeps its context small; what mattered is already in the model's own notes and plan. */
function compact(messages, keep) {
  const tools = messages.filter((message) => message.role === 'tool');
  for (const message of tools.slice(0, Math.max(0, tools.length - keep))) {
    if (!message.__compacted && message.content.length > 600) {
      message.content = `${message.content.slice(0, 400)} ...[older result shortened]`;
      message.__compacted = true;
    }
  }
}

/**
 * @param {object} p
 * @param {object} p.service      { generateCompletion(messages, options) } (openrouterService)
 * @param {object} p.registry     ToolRegistry
 * @param {string} p.phase        the workflow phase the tools are offered in
 * @param {string[]} [p.access]   access classes allowed in this run (default read + research)
 * @param {string[]} [p.names]    the tools relevant to THIS task (the model sees nothing else)
 * @param {Array}  p.messages     system + user messages to start from
 * @param {string} [p.terminal]   the tool whose accepted call completes the run
 * @param {object} [p.budgets]    overrides of DEFAULT_BUDGETS
 * @param {object} [p.ctx]        passed to every handler
 * @param {function} [p.approve]  async ({ tool, args, reason }) => boolean for destructive / high-impact calls
 * @param {function} [p.onEvent]  execution log hook
 * @returns {{ status, result, message, history, turns, toolCalls, usage }}
 */
async function runAgent({ service, registry, phase, access = ['read', 'research'], names = null, messages, terminal = null, model, budgets = {}, ctx = {}, approve = null, onEvent = () => {}, signal = null, sleep = sleepFor, temperature = 0.1, reasoning = { effort: 'low', exclude: true } }) {
  const limits = { ...DEFAULT_BUDGETS, ...budgets };
  const startedAt = Date.now();
  const history = [];
  const record = (entry) => { const item = { at: Date.now() - startedAt, ...entry }; history.push(item); try { onEvent(item); } catch { /* the log hook is optional */ } };
  const conversation = messages.map((message) => ({ ...message }));
  const offered = registry.definitionsFor({ phase, access, names });
  if (terminal && !offered.some((tool) => tool.function.name === terminal)) throw new Error(`The terminal tool "${terminal}" is not offered in phase ${phase}.`);
  const seen = new Map();
  const usage = { totalTokens: 0, calls: 0 };
  let toolCalls = 0;
  let consecutiveErrors = 0;
  let idle = 0;
  let turns = 0;
  const finish = (status, extra = {}) => ({ status, result: null, message: '', history, turns, toolCalls, usage, ...extra });
  const bail = () => { const error = abortError(); error.history = history; return error; };

  for (; turns < limits.maxTurns;) {
    if (signal?.aborted) throw bail();
    if (Date.now() - startedAt >= limits.totalTimeoutMs) { record({ type: 'stop', reason: 'timeout' }); return finish('timeout'); }
    if (usage.totalTokens >= limits.maxTotalTokens) { record({ type: 'stop', reason: 'token_limit' }); return finish('token_limit'); }
    if (toolCalls >= limits.maxToolCalls) { record({ type: 'stop', reason: 'tool_limit' }); return finish('tool_limit'); }
    const lastTurn = turns === limits.maxTurns - 1;
    if (lastTurn && terminal) conversation.push({ role: 'user', content: `This is your last turn: call ${terminal} now with what you know.` });
    compact(conversation, limits.keepFullResults);

    let completion;
    let attempt = 0;
    for (;;) {
      try {
        completion = await service.generateCompletion(conversation.map(({ __compacted, ...rest }) => rest), {
          model, tools: offered, tool_choice: lastTurn && terminal ? { type: 'function', function: { name: terminal } } : 'auto',
          temperature, max_tokens: limits.maxTokensPerTurn, timeout: limits.turnTimeoutMs, reasoning, response_format: false, ...(signal ? { signal } : {})
        });
        break;
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw bail();
        const again = attempt < limits.retries && isTransientError(error, { retryTimeouts: true });
        record({ type: 'model_error', turn: turns + 1, attempt: attempt + 1, message: String(error?.message || error).slice(0, 200), willRetry: again });
        if (!again) return finish('model_error', { error });
        attempt += 1;
        await sleep(Math.min(8000, 800 * 2 ** (attempt - 1)), signal);
      }
    }
    turns += 1;
    usage.calls += 1;
    usage.totalTokens += Number(completion?.usage?.total_tokens ?? ((completion?.usage?.prompt_tokens || 0) + (completion?.usage?.completion_tokens || 0))) || 0;

    const allCalls = Array.isArray(completion?.tool_calls) ? completion.tool_calls : [];
    if (!allCalls.length) {
      idle += 1;
      record({ type: 'model', turn: turns, toolCalls: 0, note: 'no tool call' });
      if (idle >= 2) return finish('stopped', { message: String(completion?.content || '').slice(0, 2000) });
      conversation.push({ role: 'assistant', content: completion?.content || '' }, { role: 'user', content: terminal ? `Continue by calling a tool, or call ${terminal} when you are done.` : 'Continue by calling a tool.' });
      continue;
    }
    idle = 0;
    const calls = allCalls.slice(0, limits.maxCallsPerTurn);
    record({ type: 'model', turn: turns, toolCalls: calls.length, dropped: allCalls.length - calls.length });
    conversation.push({ role: 'assistant', content: null, tool_calls: calls });

    const run = async (call) => {
      const name = call.function?.name;
      const tool = registry.get(name);
      const started = Date.now();
      const entry = { type: 'tool', turn: turns, tool: name, access: tool?.access || null };
      let result;
      const checked = registry.validate(name, call.function?.arguments);
      if (!tool) result = { error: `Unknown tool "${name}".` };
      else if (!registry.permits(name, { phase, access, names })) result = { error: `The tool "${name}" is not available for this task in phase ${phase}.`, code: 'NOT_PERMITTED' };
      else if (!checked.ok) result = { error: `Invalid arguments: ${checked.errors.join('; ')}`, code: 'INVALID_ARGUMENTS' };
      else {
        entry.args = JSON.stringify(checked.args).slice(0, 200);
        const key = `${name}:${JSON.stringify(checked.args)}`;
        const reason = typeof tool.approval === 'function' ? tool.approval(checked.args, ctx) : '';
        if (seen.has(key) && tool.access === 'read' && !tool.terminal) result = { error: 'You already made exactly this call. Use its earlier result or try something different.', code: 'DUPLICATE' };
        else if (reason && !(approve && await approve({ tool: name, args: checked.args, reason }))) result = { error: `This call needs the owner's approval first: ${reason}`, code: 'APPROVAL_REQUIRED' };
        else {
          seen.set(key, true);
          try { result = await withTimeout(Promise.resolve(tool.handler(checked.args, ctx)), tool.timeoutMs || limits.toolTimeoutMs, `Tool ${name}`); }
          catch (error) {
            if (signal?.aborted) throw bail();
            result = { error: `The tool failed: ${String(error?.message || error).split('\n')[0].slice(0, 200)}`, code: error?.code || 'TOOL_ERROR' };
          }
        }
      }
      const ok = !result?.error;
      const body = clip(JSON.stringify(result ?? null), Math.min(tool?.maxResultChars || limits.maxResultChars, limits.maxResultChars));
      record({ ...entry, ok, code: result?.code, ms: Date.now() - started, chars: body.length, error: ok ? undefined : String(result.error).slice(0, 160) });
      return { call, name, tool, result, ok, body };
    };

    const readOnly = calls.every((call) => registry.get(call.function?.name)?.access === 'read');
    const outcomes = [];
    if (readOnly) outcomes.push(...await Promise.all(calls.map(run)));
    else for (const call of calls) { outcomes.push(await run(call)); if (outcomes.at(-1).tool?.terminal && outcomes.at(-1).ok) break; }
    let completed = null;
    for (const outcome of outcomes) {
      toolCalls += 1;
      consecutiveErrors = outcome.ok ? 0 : consecutiveErrors + 1;
      conversation.push({ role: 'tool', tool_call_id: outcome.call.id, content: outcome.body });
      if (outcome.tool?.terminal && outcome.ok && !completed) completed = outcome;
    }
    if (completed) { record({ type: 'complete', tool: completed.name, turn: turns }); return finish('completed', { result: completed.result }); }
    if (consecutiveErrors >= limits.maxConsecutiveToolErrors) { record({ type: 'stop', reason: 'tool_errors' }); return finish('tool_errors'); }
  }
  record({ type: 'stop', reason: 'turn_limit' });
  return finish('turn_limit');
}

module.exports = { runAgent, DEFAULT_BUDGETS };
