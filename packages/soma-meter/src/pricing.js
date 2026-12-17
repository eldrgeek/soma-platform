/**
 * @typedef {'tts_chars' | 'llm_input_tokens' | 'llm_output_tokens' | 'images' | 'convai_minutes' | 'web_searches'} UsageKind
 */

/** @type {readonly UsageKind[]} */
export const USAGE_KINDS = [
  'tts_chars',
  'llm_input_tokens',
  'llm_output_tokens',
  'images',
  'convai_minutes',
  'web_searches',
];

export const PRICING = {
  tts_per_1k_chars: 0.22,
  llm_input_per_mtok: 3.0,
  llm_output_per_mtok: 15.0,
  image_per_image: 0.05,
  convai_per_minute: 0.1,
  web_search_per_search: 0.01,
};

/**
 * Exact list prices per million tokens for current models (Anthropic first-party API,
 * checked 2026-12-17). `cacheReadPerMtok` is the published cache-read rate;
 * cache writes (5-minute TTL) bill at 1.25x input. Exact ids win over the
 * family prefixes below, which keep PlayMaker's older numbers.
 */
export const MODEL_PRICES = {
  'claude-fable-5-2': { inPerMtok: 8.0, outPerMtok: 40.0, cacheReadPerMtok: 0.2 },
  'claude-opus-5-5': { inPerMtok: 4.0, outPerMtok: 20.0, cacheReadPerMtok: 0.2 },
  'claude-sonnet-5-5': { inPerMtok: 2.0, outPerMtok: 10.0, cacheReadPerMtok: 0.1 },
  'claude-haiku-5-5': { inPerMtok: 0.1, outPerMtok: 0.5, cacheReadPerMtok: 0.01 },
};

export const CACHE_WRITE_MULTIPLIER = 1.25;

const MODEL_RATES = [
  { prefix: 'claude-opus', inPerMtok: 5.0, outPerMtok: 25.0 },
  { prefix: 'claude-sonnet', inPerMtok: 3.0, outPerMtok: 15.0 },
  { prefix: 'claude-haiku', inPerMtok: 1.0, outPerMtok: 5.0 },
];

/**
 * @param {string} [model]
 */
function llmRates(model) {
  if (model && MODEL_PRICES[model]) return MODEL_PRICES[model];
  if (model) {
    const hit = MODEL_RATES.find((r) => model.startsWith(r.prefix));
    if (hit) return hit;
  }
  return { inPerMtok: PRICING.llm_input_per_mtok, outPerMtok: PRICING.llm_output_per_mtok };
}

/**
 * @param {UsageKind} kind
 * @param {number} amount
 * @param {string} [model]
 */
export function costUsd(kind, amount, model) {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  switch (kind) {
    case 'tts_chars':
      return (amount / 1_000) * PRICING.tts_per_1k_chars;
    case 'llm_input_tokens':
      return (amount / 1_000_000) * llmRates(model).inPerMtok;
    case 'llm_output_tokens':
      return (amount / 1_000_000) * llmRates(model).outPerMtok;
    case 'images':
      return amount * PRICING.image_per_image;
    case 'convai_minutes':
      return amount * PRICING.convai_per_minute;
    case 'web_searches':
      return amount * PRICING.web_search_per_search;
    default:
      return 0;
  }
}

/** Pre-spend estimate for one TTS line. */
export function estimateTtsUsd(chars) {
  return costUsd('tts_chars', chars);
}

/** Pre-spend estimate for Convai: worst case = max_duration_seconds cap. */
export function estimateConvaiUsd(maxDurationSeconds) {
  return costUsd('convai_minutes', maxDurationSeconds / 60);
}

/** Pre-spend LLM estimate: input chars/4 tokens + max_output_tokens worst case. */
export function estimateLlmUsd(inputChars, maxOutputTokens, model) {
  const inTok = Math.ceil(Math.max(0, inputChars) / 4);
  return (
    costUsd('llm_input_tokens', inTok, model) +
    costUsd('llm_output_tokens', maxOutputTokens, model)
  );
}

/** Pre-spend web_search estimate at maxUses × list price. */
export function estimateWebSearchUsd(maxUses) {
  return Math.max(0, maxUses) * PRICING.web_search_per_search;
}

/**
 * Dollar cost of one LLM call from its usage block, at list price.
 * `inputTokens` is the uncached input (Anthropic's `usage.input_tokens`);
 * cache reads and writes are counted separately, as the API reports them.
 *
 * @param {{
 *   model?: string;
 *   inputTokens?: number;
 *   outputTokens?: number;
 *   cacheReadTokens?: number;
 *   cacheWriteTokens?: number;
 * }} call
 */
export function llmCallCostUsd(call) {
  const r = llmRates(call.model);
  const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  const cacheRead = 'cacheReadPerMtok' in r ? r.cacheReadPerMtok : r.inPerMtok * 0.1;
  return (
    (n(call.inputTokens) * r.inPerMtok +
      n(call.outputTokens) * r.outPerMtok +
      n(call.cacheReadTokens) * cacheRead +
      n(call.cacheWriteTokens) * r.inPerMtok * CACHE_WRITE_MULTIPLIER) /
    1_000_000
  );
}
