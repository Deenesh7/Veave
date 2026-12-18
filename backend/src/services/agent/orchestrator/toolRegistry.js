/**
 * One registry of the tools a model may call, whatever they do (read the code, browse the web, change files, run a check).
 * A tool declares its access class (read | research | write | exec), the phases it may be offered in, and a JSON-schema subset for
 * its arguments. The registry builds the OpenRouter tool definitions for ONE task (only the tools that are relevant and permitted
 * now) and validates every call before a handler runs. Handlers are plain functions: existing implementations are wrapped, not copied.
 */
const ACCESS = ['read', 'research', 'write', 'exec'];
const PHASES = ['UNDERSTAND', 'INSPECT', 'PLAN', 'RESEARCH', 'EXECUTE', 'VALIDATE', 'REPAIR', 'COMPLETE'];

const typeOf = (value) => (Array.isArray(value) ? 'array' : value === null ? 'null' : Number.isInteger(value) ? 'integer' : typeof value);

/** Validates `value` against the schema subset used by the tools (type, enum, required, items, min/max, length). Returns a list of problems. */
function validateValue(value, schema, path = 'arguments') {
  if (!schema || !schema.type) return [];
  const actual = typeOf(value);
  const wanted = schema.type;
  const typeOk = wanted === actual || (wanted === 'number' && actual === 'integer');
  if (!typeOk) return [`${path} must be ${wanted === 'integer' ? 'an integer' : `a ${wanted}`} (got ${actual})`];
  const problems = [];
  if (schema.enum && !schema.enum.includes(value)) problems.push(`${path} must be one of: ${schema.enum.join(', ')}`);
  if (wanted === 'string') {
    if (schema.maxLength && value.length > schema.maxLength) problems.push(`${path} is longer than ${schema.maxLength} characters`);
    if (schema.minLength && value.length < schema.minLength) problems.push(`${path} is shorter than ${schema.minLength} characters`);
  }
  if (wanted === 'integer' || wanted === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) problems.push(`${path} must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) problems.push(`${path} must be at most ${schema.maximum}`);
  }
  if (wanted === 'array') {
    if (schema.maxItems && value.length > schema.maxItems) problems.push(`${path} has more than ${schema.maxItems} items`);
    if (schema.items) value.forEach((item, index) => problems.push(...validateValue(item, schema.items, `${path}[${index}]`)));
  }
  if (wanted === 'object') {
    for (const key of schema.required || []) if (value[key] === undefined || value[key] === null) problems.push(`${path}.${key} is required`);
    const props = schema.properties || {};
    for (const [key, item] of Object.entries(value)) {
      if (props[key]) problems.push(...validateValue(item, props[key], `${path}.${key}`));
      else if (schema.additionalProperties === false) problems.push(`${path}.${key} is not a known argument`);
    }
  }
  return problems;
}

class ToolRegistry {
  constructor() {
    this.tools = new Map();
  }

  /**
   * @param {object} tool { name, description, parameters, access, phases, handler, approval?, terminal?, maxResultChars?, timeoutMs? }
   *   approval(args, ctx) -> string | '' : a reason when this call is destructive or high-impact and needs the owner's approval first.
   *   terminal: a successful call ends the agent run (submit_plan, finish_research).
   */
  register(tool) {
    if (!tool?.name || typeof tool.handler !== 'function') throw new Error('A tool needs a name and a handler.');
    if (!ACCESS.includes(tool.access)) throw new Error(`Tool ${tool.name}: access must be one of ${ACCESS.join(', ')}.`);
    for (const phase of tool.phases || []) if (!PHASES.includes(phase)) throw new Error(`Tool ${tool.name}: unknown phase ${phase}.`);
    if (this.tools.has(tool.name)) throw new Error(`Tool ${tool.name} is already registered.`);
    this.tools.set(tool.name, { parameters: { type: 'object', properties: {} }, phases: PHASES.slice(), ...tool });
    return this;
  }

  has(name) { return this.tools.has(name); }

  get(name) { return this.tools.get(name) || null; }

  list() { return [...this.tools.values()].map(({ name, access, phases, terminal }) => ({ name, access, phases, terminal: Boolean(terminal) })); }

  /** Is this tool offered now? Phase, access class and the task's own allowlist must all agree. */
  permits(name, { phase, access = ACCESS, names = null } = {}) {
    const tool = this.tools.get(name);
    if (!tool) return false;
    if (phase && !tool.phases.includes(phase)) return false;
    if (!access.includes(tool.access)) return false;
    if (names && !names.includes(name)) return false;
    return true;
  }

  /** The OpenRouter tool definitions for one task: only what is relevant to it and permitted in this phase. */
  definitionsFor({ phase, access = ACCESS, names = null } = {}) {
    return [...this.tools.values()].filter((tool) => this.permits(tool.name, { phase, access, names })).map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
  }

  /** Parses and checks the raw arguments of a model call. Returns { ok, args } or { ok: false, errors }. */
  validate(name, raw) {
    const tool = this.tools.get(name);
    if (!tool) return { ok: false, errors: [`Unknown tool "${name}".`] };
    let args = raw;
    if (typeof raw === 'string') {
      try { args = raw.trim() ? JSON.parse(raw) : {}; } catch { return { ok: false, errors: ['The arguments were not valid JSON.'] }; }
    }
    if (args === null || args === undefined) args = {};
    if (typeOf(args) !== 'object') return { ok: false, errors: ['The arguments must be a JSON object.'] };
    // A tool may repair harmless slips (a string where a list is expected, text slightly over its limit) instead of failing the whole call.
    if (typeof tool.normalize === 'function') { try { args = tool.normalize(args) || args; } catch { /* the plain check below reports it */ } }
    const errors = validateValue(args, { additionalProperties: false, ...tool.parameters, type: 'object' });
    return errors.length ? { ok: false, errors } : { ok: true, args };
  }
}

module.exports = { ToolRegistry, validateValue, ACCESS, PHASES };
