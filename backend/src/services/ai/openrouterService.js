const axios = require('axios');
const https = require('node:https');
const logger = require('../../utils/logger');
const {
  AIError,
  OpenRouterAuthError,
  OpenRouterRateLimitError,
  OpenRouterCreditError,
  OpenRouterModelError,
  OpenRouterTimeoutError,
  OpenRouterNetworkError,
  OpenRouterAPIError
} = require('../../utils/errors');
const { FILE_OPERATIONS_TOOL } = require('./aiProtocol');

// OpenRouter rejects requests whose total text input exceeds 8 MB. Stay safely under it.
const MAX_INPUT_BYTES = Number.parseInt(process.env.OPENROUTER_MAX_INPUT_BYTES, 10) || 7_000_000;

// Connection-level failures (no HTTP response) are safe to retry: the request never completed.
// EPIPE/ECONNRESET usually mean a stale keep-alive socket or the server closed a large upload early,
// so retries use a fresh, non-pooled connection.
const CONTEXT_TOO_LONG = /context[ _-]?length|maximum context|context window|too many (?:input )?tokens|prompt is too long|input is too long|reduce the length of the (?:messages|prompt)/i;
const NETWORK_RETRY_PATTERN = /EPIPE|ECONNRESET|socket hang up|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/i;
const freshAgent = new https.Agent({ keepAlive: false });

async function postWithNetworkRetry(url, payload, config, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await axios.post(url, payload, attempt === 1 ? config : { ...config, httpsAgent: freshAgent });
    } catch (error) {
      lastError = error;
      const text = `${error?.code || ''} ${error?.message || ''}`;
      const retryable = !error.response && !/timeout/i.test(text) && error?.code !== 'ECONNABORTED' && NETWORK_RETRY_PATTERN.test(text);
      if (!retryable || attempt === attempts) throw error;
      logger.warn?.(`OpenRouter connection error (${error.code || error.message}); retrying ${attempt}/${attempts - 1}`);
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
  throw lastError;
}

function collectTextBlocks(messages) {
  const blocks = [];
  messages.forEach((message, mi) => {
    if (typeof message.content === 'string') blocks.push({ mi, pi: null, text: message.content });
    else if (Array.isArray(message.content)) {
      message.content.forEach((part, pi) => {
        if (part?.type === 'text' && typeof part.text === 'string') blocks.push({ mi, pi, text: part.text });
      });
    }
  });
  return blocks;
}

/**
 * Return messages whose combined text is at most maxBytes. The largest text blocks are
 * trimmed first (keeping their head and tail) so instructions at either end survive.
 * Images are not counted. Input is never mutated.
 */
function fitMessagesToLimit(messages, maxBytes = MAX_INPUT_BYTES) {
  if (!Array.isArray(messages)) return messages;
  const blocks = collectTextBlocks(messages);
  const sizes = blocks.map((b) => Buffer.byteLength(b.text));
  let total = sizes.reduce((a, b) => a + b, 0);
  if (total <= maxBytes) return messages;

  const marker = '\n\n[...content truncated to fit the 8 MB input limit...]\n\n';
  const out = messages.map((m) => ({ ...m, content: Array.isArray(m.content) ? m.content.map((p) => ({ ...p })) : m.content }));
  let guard = 0;
  while (total > maxBytes && guard++ < 50) {
    let idx = 0;
    sizes.forEach((s, i) => { if (s > sizes[idx]) idx = i; });
    const excess = total - maxBytes;
    const keepChars = Math.max(2000, blocks[idx].text.length - excess - marker.length - 1024);
    if (keepChars >= blocks[idx].text.length) break;
    const head = Math.ceil(keepChars * 0.6);
    const tail = keepChars - head;
    const trimmed = blocks[idx].text.slice(0, head) + marker + blocks[idx].text.slice(blocks[idx].text.length - tail);
    blocks[idx].text = trimmed;
    const newSize = Buffer.byteLength(trimmed);
    total -= sizes[idx] - newSize;
    sizes[idx] = newSize;
    const { mi, pi } = blocks[idx];
    if (pi === null) out[mi].content = trimmed; else out[mi].content[pi].text = trimmed;
  }
  logger.warn(`OpenRouter input trimmed to ${total} bytes (limit ${maxBytes})`);
  return out;
}

// Veave reaches its models only through OpenRouter. Which model answers is configuration (config/aiConfig, modelRouting), never code.
const aiConfig = require('../../config/aiConfig');
const LUNA_LABEL = 'Veave AI';

class OpenRouterService {
  constructor() {
    this.apiKey = process.env.OPENROUTER_API_KEY;
    // null: the configured default model (AI_MODEL_DEFAULT) is used; a caller may still set a model here.
    this.model = null;
    this.baseURL = 'https://openrouter.ai/api/v1';
  }

  /**
   * Detect model capabilities for structured outputs, tools, or delimiter fallbacks.
   */
  detectCapabilities() {
    return { supportsTools: true, supportsJsonSchema: false, preferredMode: 'tools' };
  }

  /**
   * The model a call would use first (see modelRouting.plan): the configured model of its task, a Template Studio scope, or a model the
   * caller names that the deployment configured. Names that are not configured anywhere (old Gemini, Claude or GPT selections saved in
   * the UI or in old jobs) are ignored, as before. With no more specific setting this is the default model (AI_MODEL_DEFAULT).
   */
  resolveModel(requested = null, task = null) {
    return this.routeFor({ model: requested, task }).models[0];
  }

  /** The models to try for a call, in order (primary, then the bounded configured fallbacks). */
  routeFor(options = {}) {
    return require('./modelRouting').plan({
      task: options.task || null,
      model: options.model || null,
      pinModel: Boolean(options.pinModel),
      contextTask: require('../../utils/aiContext').get().aiTask || require('../../utils/aiContext').get().aiDefaultTask || null,
      scopeModel: require('../../utils/modelScope').current()
    });
  }

  /**
   * Runs one call over its route: the primary model, then each configured fallback once, only after a failure another model can get past
   * (modelRouting.canFallBack). Every attempt is checked against and counted in the job's execution budget, so a fallback never gets
   * calls the budget does not have. The attempts and their outcome are kept in the budget's record and logged.
   */
  async _routed(options, attempt) {
    const route = this.routeFor(options);
    const routing = require('./modelRouting');
    const models = options.fallback === false || route.pinned ? route.models.slice(0, 1) : route.models;
    const budget = require('./executionBudget').current();
    let pendingFallback = null;
    for (let index = 0; index < models.length; index += 1) {
      const model = models[index];
      try {
        const result = await attempt(model, route.task);
        if (pendingFallback) { pendingFallback.outcome = 'succeeded'; budget?.noteFallback(pendingFallback); logger.info(`AI ${route.task}: fallback model ${model} answered after ${pendingFallback.from} failed (${pendingFallback.reason}).`); }
        return result && typeof result === 'object' && !Array.isArray(result) ? Object.assign(result, { model: result.model || model, task: route.task }) : result;
      } catch (error) {
        if (pendingFallback) { pendingFallback.outcome = 'failed'; budget?.noteFallback(pendingFallback); }
        pendingFallback = null;
        if (index === models.length - 1 || !routing.canFallBack(error)) throw error;
        pendingFallback = { task: route.task, from: model, to: models[index + 1], reason: routing.failureKind(error) };
        logger.warn(`AI ${route.task}: ${model} failed (${pendingFallback.reason}); trying the configured fallback model ${models[index + 1]}.`);
      }
    }
    throw new AIError('No AI model was available for this request.');
  }

  /** Budget check before a call is sent; the usage (or the failure) is counted after it. */
  // Every attempt (primary or fallback model) is also admitted by the platform and account spend limits first (billing/spendGuard,
  // WP3): refused when the emergency stop is on or a limit has no room, and its real cost is counted when it ends.
  async _metered(task, model, send, usageOf = (result) => result?.usage || null) {
    const budget = require('./executionBudget').current();
    if (budget) budget.beforeCall({ task, model });
    const context = require('../../utils/aiContext').get();
    let ticket;
    try {
      ticket = await require('../billing/spendGuard').admitCall({ userId: context.userId || null, model, category: context.billingCategory || context.feature || '' });
    } catch (error) {
      if (budget) budget.afterCall({ model, usage: null, ok: false });
      throw error;
    }
    require('./openrouterCallLog').noteRequested(model);
    try {
      const result = await send();
      const used = usageOf(result);
      if (budget) budget.afterCall({ model, usage: used, ok: true });
      await ticket.finish({ costUsd: used && used.cost !== undefined ? used.cost : null, ok: true });
      return result;
    } catch (error) {
      if (budget) budget.afterCall({ model, usage: error?.usage || null, ok: false });
      await ticket.finish({ costUsd: error?.usage?.cost ?? null, ok: false });
      throw error;
    }
  }

  /** The max_tokens a call may ask for: its own request, capped by AI_MAX_OUTPUT_TOKENS_PER_CALL (config/billingConfig). */
  _maxTokens(requested) {
    const cap = require('../../config/billingConfig').billingSettings().maxOutputTokensPerCall;
    return Math.min(Number(requested) || 16000, cap);
  }

  isConfigured() {
    const key = String(process.env.OPENROUTER_API_KEY || '').trim();
    return Boolean(key) && key !== 'your_openrouter_api_key';
  }

  /**
   * Live check that the OpenRouter key works and that the configured default model (AI_MODEL_DEFAULT) is available to it.
   * Returns { ok, status, model, message }.
   */
  async checkConnection() {
    let model;
    try { model = this.model || aiConfig.defaultModel(); } catch (error) { return { ok: false, status: 'missing_model', model: null, message: error.message }; }
    if (!this.isConfigured()) {
      return { ok: false, status: 'missing_key', model: model, message: 'OPENROUTER_API_KEY is not set.' };
    }
    try {
      const { data } = await axios.get(`${this.baseURL}/models/${model}/endpoints`, {
        headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` },
        timeout: 15000
      });
      const endpoints = data?.data?.endpoints || [];
      if (data?.data && endpoints.length === 0) {
        return { ok: false, status: 'model_unavailable', model: model, message: `OpenRouter has no endpoints for ${model}.` };
      }
      return { ok: true, status: 'connected', model: model, message: `Connected to OpenRouter. Model: ${model}.` };
    } catch (err) {
      const code = err.response?.status;
      if (code === 401 || code === 403) return { ok: false, status: 'auth_failed', model: model, message: 'OpenRouter rejected the API key.' };
      if (code === 404) return { ok: false, status: 'model_unavailable', model: model, message: `OpenRouter does not know the model ${model}.` };
      return { ok: false, status: 'unreachable', model: model, message: `Could not reach OpenRouter: ${err.message}` };
    }
  }

  async generateCompletion(messages, options = {}) {
    return this._routed(options, (model, task) => this._completeWith(messages, options, model, task));
  }

  async _completeWith(messages, options, targetModel, task) {
    // `countAs`: how the call is counted in the budget when it is not a call of its own kind (the continuation of a cut-off answer).
    return this._metered(options.countAs || task, targetModel, () => this._completeOnce(messages, options, targetModel, task));
  }

  async _completeOnce(messages, options = {}, targetModel = this.model || aiConfig.defaultModel(), task = 'other') {
    messages = fitMessagesToLimit(messages);
    const callStarted = Date.now();
    try {
      const reqPayload = {
        model: targetModel,
        messages,
        temperature: options.temperature !== undefined ? options.temperature : 0.7,
        max_tokens: this._maxTokens(options.max_tokens),
        usage: { include: true }
      };
      // OpenRouter shows this id next to each request in its own dashboard: it is how a request is traced back to a Veave user.
      const callerId = require('../../utils/aiContext').get().userId;
      if (callerId) reqPayload.user = String(callerId);
      if (options.tools) {
        reqPayload.tools = options.tools;
        if (options.tool_choice) reqPayload.tool_choice = options.tool_choice;
      } else if (options.response_format !== false) {
        reqPayload.response_format = options.response_format || { type: 'json_object' };
      }
      if (options.plugins) reqPayload.plugins = options.plugins;
      if (options.reasoning) reqPayload.reasoning = options.reasoning;

      const startedAt = Date.now();
      const response = await postWithNetworkRetry(`${this.baseURL}/chat/completions`, reqPayload, {
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
          'HTTP-Referer': process.env.CLIENT_URL || 'http://localhost:5173',
          'X-Title': 'Veave AI',
          'Content-Type': 'application/json'
        },
        timeout: options.timeout || 120000,
        // A cancelled job must stop paying for a model call that is already in flight.
        ...(options.signal ? { signal: options.signal } : {})
      });

      const choice = response.data.choices?.[0]?.message;
      require('./openrouterCallLog').record({ model: response.data.model || targetModel, requestedModel: targetModel, provider: response.data.provider, generationId: response.data.id, usage: response.data.usage, durationMs: Date.now() - startedAt, empty: !choice?.content && !choice?.tool_calls?.length });
      if (!choice?.content && !choice?.tool_calls?.length) {
        const first = response.data.choices?.[0] || {};
        logger.warn(`OpenRouter returned no content: model=${response.data.model || targetModel} provider=${response.data.provider || 'n/a'} finish=${first.finish_reason || 'n/a'} native_finish=${first.native_finish_reason || 'n/a'} error=${JSON.stringify(first.error || response.data.error || null)} refusal=${JSON.stringify(choice?.refusal || null)} reasoningChars=${String(choice?.reasoning || '').length} usage=${JSON.stringify(response.data.usage || null)}`);
      }
      return {
        content: choice?.content || choice?.reasoning || '',
        reasoning: choice?.reasoning || null,
        tool_calls: choice?.tool_calls || null,
        // Sources the model used when the web search plugin was on ([{ type: 'url_citation', url_citation: { url, title, content } }]).
        annotations: choice?.annotations || null,
        finishReason: response.data.choices?.[0]?.finish_reason || null,
        usage: response.data.usage
      };
    } catch (error) {
      if (!options.signal?.aborted) { try { require('../../utils/jobProfiler').noteCall({ model: targetModel, ok: false, ms: Date.now() - callStarted }); } catch { /* profiling is optional */ } }
      if (error instanceof AIError) throw error;
      // A cancelled job (or a job that ran out of time) aborted the call: that is not a failure of the AI service.
      if (options.signal?.aborted || error?.name === 'CanceledError' || error?.code === 'ERR_CANCELED') {
        throw Object.assign(new Error('The AI request was cancelled.'), { name: 'AbortError', code: 'ABORT_ERR' });
      }
      logger.error(`OpenRouter API Error: ${error.message}`);
      if (error.code === 'ECONNABORTED' || (error.message && error.message.toLowerCase().includes('timeout'))) {
        throw new OpenRouterTimeoutError(`The AI request timed out: ${error.message}`);
      }
      if (error.response) {
        const status = error.response.status;
        const data = error.response.data;
        const baseMessage = data?.error?.message || data?.message || error.message;
        const providerDetail = data?.error?.metadata?.raw || data?.error?.metadata?.message || data?.error?.metadata?.error;
        const serializedDetail = typeof providerDetail === 'string'
          ? providerDetail
          : providerDetail && typeof providerDetail === 'object'
          ? JSON.stringify(providerDetail)
          : '';
        const msg = serializedDetail && !String(baseMessage).includes(serializedDetail)
          ? `${baseMessage}: ${serializedDetail}`
          : baseMessage;
        logger.error(`OpenRouter HTTP ${status}: ${msg}`);
        if (status === 401) {
          { const authError = new OpenRouterAuthError('The AI service is not available right now. Please try again later.'); authError.permanent = true; throw authError; }
        }
        if (status === 402) {
          const match = typeof msg === 'string' && msg.match(/can only afford (\d+)/i);
          if (match && !options._retried402) {
            const affordable = parseInt(match[1], 10);
            if (affordable >= 200) {
              const reduced = Math.min(affordable, this._maxTokens(options.max_tokens));
              logger.warn(`OpenRouter 402 credit limit encountered; auto-retrying with affordable max_tokens: ${reduced}`);
              return await this._completeWith(messages, {
                ...options,
                max_tokens: reduced,
                _retried402: true
              }, targetModel, task);
            }
          }
          throw new OpenRouterCreditError('The AI service is out of credits or capacity. Please try again later.');
        }
        if (status === 429) {
          throw new OpenRouterRateLimitError('The AI service is busy. Please try again in a moment.');
        }
        if (status === 400 && /provider returned error/i.test(String(baseMessage)) && !options._retried400) {
          logger.warn('OpenRouter provider rejected advanced generation parameters; retrying once without forced tool choice or reasoning controls.');
          return await this._completeWith(messages, {
            ...options,
            reasoning: undefined,
            tool_choice: undefined,
            _retried400: true
          }, targetModel, task);
        }
        // "This model's maximum context length is ..." names the model, but the request was too large, not the model unavailable.
        if (typeof msg === 'string' && CONTEXT_TOO_LONG.test(msg)) {
          throw Object.assign(new OpenRouterAPIError(`The request was too large for the AI model: ${msg}`, status), { code: 'OPENROUTER_CONTEXT_TOO_LONG', contextTooLong: true, permanent: true });
        }
        if (status === 404 || (typeof msg === 'string' && (msg.toLowerCase().includes('model') || msg.toLowerCase().includes('not found')))) {
          { const modelError = new OpenRouterModelError(`The AI model ${targetModel} is unavailable. Please try again later.`); modelError.permanent = true; modelError.model = targetModel; throw modelError; }
        }
        throw new OpenRouterAPIError(`The AI service returned an error (${status}): ${msg}`, status);
      }
      if (error.request) {
        throw new OpenRouterNetworkError(`Could not reach the AI service: ${error.message}`);
      }
      throw new AIError(`Failed to generate completion from AI service: ${error.message}`);
    }
  }

  async streamCompletion(messages, options = {}, onChunk) {
    // A stream that already sent text cannot move to another model without repeating it: only a stream that failed before its
    // first chunk falls back.
    let started = false;
    const forward = (chunk) => { started = true; if (onChunk) onChunk(chunk); };
    return this._routed(options, (model, task) => {
      const meta = {};
      return this._metered(options.countAs || task, model, () => this._streamOnce(messages, options, model, forward, meta).catch((error) => {
        if (started) error.noFallback = true;
        throw error;
      }), () => meta.usage);
    });
  }

  async _streamOnce(messages, options = {}, targetModel = this.model || aiConfig.defaultModel(), onChunk, meta = {}) {
    messages = fitMessagesToLimit(messages);
    try {
      const reqPayload = {
        model: targetModel,
        messages,
        temperature: options.temperature || 0.7,
        max_tokens: this._maxTokens(options.max_tokens),
        response_format: { type: 'json_object' },
        stream: true,
        // The last streamed chunk then carries the tokens and the cost, so a streamed answer is logged like any other.
        usage: { include: true }
      };
      if (options.plugins) reqPayload.plugins = options.plugins;
      const callerId = require('../../utils/aiContext').get().userId;
      if (callerId) reqPayload.user = String(callerId);
      const startedAt = Date.now();
      const response = await axios.post(`${this.baseURL}/chat/completions`, reqPayload, {
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
          'HTTP-Referer': process.env.CLIENT_URL || 'http://localhost:5173',
          'X-Title': 'Veave AI',
          'Content-Type': 'application/json'
        },
        responseType: 'stream',
        timeout: 120000
      });

      return new Promise((resolve, reject) => {
        let fullText = '';
        let finalUsage = null; let answeredModel = ''; let answerId = ''; let answeredBy = ''; let logged = false;
        const logOnce = () => {
          if (logged) return;
          logged = true;
          meta.usage = finalUsage;
          require('./openrouterCallLog').record({ model: answeredModel || targetModel, requestedModel: targetModel, provider: answeredBy, generationId: answerId, usage: finalUsage, durationMs: Date.now() - startedAt });
        };
        response.data.on('data', chunk => {
          const lines = chunk.toString().split('\n').filter(line => line.trim() !== '');
          for (const line of lines) {
            if (line === 'data: [DONE]') {
              logOnce();
              resolve(fullText);
              return;
            }
            if (line.startsWith('data: ')) {
              try {
                const data = JSON.parse(line.slice(6));
                if (data.usage) finalUsage = data.usage;
                if (data.model) answeredModel = data.model;
                if (data.id) answerId = data.id;
                if (data.provider) answeredBy = data.provider;
                if (data.choices && data.choices[0].delta && data.choices[0].delta.content) {
                  const content = data.choices[0].delta.content;
                  fullText += content;
                  if (onChunk) onChunk(content);
                }
              } catch (e) {
                // Ignore parse errors on partial chunks
              }
            }
          }
        });

        response.data.on('end', () => {
          logOnce();
          resolve(fullText);
        });

        response.data.on('error', err => {
          logOnce();
          reject(err);
        });
      });
    } catch (error) {
      logger.error(`OpenRouter Streaming API Error: ${error.message}`);
      // The kind of failure is kept (it decides whether a fallback model may be tried); the message stays the same as before.
      const status = error?.response?.status;
      const message = 'Failed to stream completion from AI service';
      if (status === 429) throw new OpenRouterRateLimitError(message);
      if (status === 402) throw new OpenRouterCreditError(message);
      if (status === 401) throw new OpenRouterAuthError(message);
      if (status === 404) throw Object.assign(new OpenRouterModelError(message), { model: targetModel });
      if (status >= 500 || status === 408) throw new OpenRouterAPIError(message, status);
      if (!status && (error.code === 'ECONNABORTED' || /timeout/i.test(String(error.message)))) throw new OpenRouterTimeoutError(message);
      if (!status && error.request) throw new OpenRouterNetworkError(message);
      throw new AIError(message);
    }
  }
}

module.exports = new OpenRouterService();
module.exports.fitMessagesToLimit = fitMessagesToLimit;

