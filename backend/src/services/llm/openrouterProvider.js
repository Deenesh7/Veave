const axios = require('axios');
const BaseLLMProvider = require('./baseProvider');
const logger = require('../../utils/logger');
const { AIError } = require('../../utils/errors');

class OpenRouterProvider extends BaseLLMProvider {
  constructor() {
    super({
      apiKey: process.env.OPENROUTER_API_KEY,
      model: 'openai/gpt-6-luna',
      name: 'openrouter'
    });
    this.baseURL = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
  }

  async _call({ system, user, temperature = 0.5, maxTokens = 8000, image, jsonMode }) {
    const messages = [];
    if (system) messages.push({ role: 'system', content: system });

    if (image?.base64) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: user || '' },
          {
            type: 'image_url',
            image_url: { url: `data:${image.mimeType || 'image/png'};base64,${image.base64}` }
          }
        ]
      });
    } else {
      messages.push({ role: 'user', content: user });
    }

    try {
      const startedAt = Date.now();
      const callerId = require('../../utils/aiContext').get().userId;
      // Admitted by the platform and account spend limits first (billing/spendGuard, WP3); output capped by AI_MAX_OUTPUT_TOKENS_PER_CALL.
      const cap = require('../../config/billingConfig').billingSettings().maxOutputTokensPerCall;
      const data = await require('../billing/spendGuard').guardedCall({ model: this.model }, async () => (await axios.post(`${this.baseURL}/chat/completions`, {
        model: this.model,
        messages,
        temperature,
        max_tokens: Math.min(Number(maxTokens) || cap, cap),
        usage: { include: true },
        ...(callerId ? { user: String(callerId) } : {}),
        ...(jsonMode ? { response_format: { type: 'json_object' } } : {})
      }, {
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
          'HTTP-Referer': process.env.CLIENT_URL || 'http://localhost:5173',
          'X-Title': 'VEAVE Prompt Engine',
          'Content-Type': 'application/json'
        },
        timeout: 120000
      })).data);

      require('../ai/openrouterCallLog').recordResponse(data, { model: this.model, requestedModel: this.model, startedAt });
      return {
        content: data.choices?.[0]?.message?.content || '',
        usage: {
          prompt: data.usage?.prompt_tokens || 0,
          completion: data.usage?.completion_tokens || 0,
          total: data.usage?.total_tokens || 0
        }
      };
    } catch (err) {
      if (err?.code === 'AI_SPEND_LIMIT' || err?.code === 'AI_EMERGENCY_STOP' || err?.code === 'AI_USER_DAILY_LIMIT') throw err; // keep the reason and the 429
      logger.error(`OpenRouter provider error: ${err.message}`);
      throw new AIError('AI request failed');
    }
  }
}

module.exports = OpenRouterProvider;
