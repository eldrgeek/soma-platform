import { llmCallCostUsd } from './pricing.js';

/**
 * @soma/meter wallet: a prepaid balance per owner, an append-only ledger,
 * and the charge for one brokered AI call = list-price cost + the owner's markup.
 *
 * Money is held as integer micro-dollars (1 USD = 1,000,000 µUSD) so that
 * thousands of 3-cent charges never drift. The store does the atomic part
 * (idempotent on `ref`, floor check, balance update); this module does the
 * arithmetic and the policy.
 *
 * @typedef {'topup' | 'charge' | 'refund' | 'adjust'} LedgerKind
 *
 * @typedef {Object} LedgerEntry
 * @property {string} id
 * @property {string} owner_id
 * @property {string | null} app
 * @property {LedgerKind} kind
 * @property {number} amount_micros   signed: + credits the wallet, - debits it
 * @property {number} cost_micros     list-price cost of a charge (0 otherwise)
 * @property {number} markup_micros   markup part of a charge (0 otherwise)
 * @property {number | null} markup_pct
 * @property {string} ref             idempotency key (Stripe session id, call id)
 * @property {Record<string, unknown>} meta
 * @property {string} created_at
 *
 * @typedef {Object} WalletRow
 * @property {string} owner_id
 * @property {number} balance_micros
 * @property {number} markup_pct
 * @property {string | null} low_notice_at
 *
 * @typedef {{ status: 'applied' | 'duplicate' | 'insufficient'; balance_micros: number; entry: LedgerEntry | null }} ApplyResult
 *
 * @typedef {Object} WalletStore
 * @property {(ownerId: string) => Promise<WalletRow | null>} getWallet
 * @property {(ownerId: string, patch: Partial<Pick<WalletRow, 'markup_pct' | 'low_notice_at'>>) => Promise<WalletRow>} upsertWallet
 * @property {(entry: Omit<LedgerEntry, 'id' | 'created_at'>, opts: { floorMicros: number | null }) => Promise<ApplyResult>} applyEntry
 * @property {(ownerId: string, opts?: { limit?: number }) => Promise<LedgerEntry[]>} listEntries
 * @property {() => Promise<number>} [markupTotalMicros]
 */

export const MICROS = 1_000_000;

/** @param {number} usd */
export function toMicros(usd) {
  if (!Number.isFinite(usd)) return 0;
  return Math.round(usd * MICROS);
}

/** @param {number} micros */
export function fromMicros(micros) {
  return Math.round(micros) / MICROS;
}

/**
 * Charge for one call: cost at list price, then the owner's markup on top.
 * Rounded up to the next micro-dollar so 0% markup never charges below cost.
 *
 * @param {number} costUsd
 * @param {number} markupPct  0 = at cost, 50 = cost x 1.5
 */
export function priceWithMarkup(costUsd, markupPct) {
  const pct = clampMarkup(markupPct);
  const cost = Math.max(0, Math.ceil(Math.max(0, costUsd) * MICROS - 1e-6));
  const markup = Math.max(0, Math.ceil((cost * pct) / 100 - 1e-6));
  return { cost_micros: cost, markup_micros: markup, total_micros: cost + markup, markup_pct: pct };
}

export const MAX_MARKUP_PCT = 1000;

/** @param {unknown} pct */
export function clampMarkup(pct) {
  const n = typeof pct === 'string' ? parseFloat(pct) : /** @type {number} */ (pct);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(MAX_MARKUP_PCT, Math.round(n * 100) / 100);
}

/**
 * Card fee Stripe keeps on a top-up (US cards: 2.9% + 30c). "At cost" includes it:
 * the wallet is credited with what actually arrives.
 *
 * @param {number} grossCents
 * @param {{ pct?: number; fixedCents?: number }} [fee]
 */
export function stripeFeeCents(grossCents, fee = {}) {
  const pct = fee.pct ?? 2.9;
  const fixed = fee.fixedCents ?? 30;
  if (!Number.isFinite(grossCents) || grossCents <= 0) return 0;
  return Math.min(grossCents, Math.round((grossCents * pct) / 100) + fixed);
}

export class InsufficientFundsError extends Error {
  /**
   * @param {string} ownerId
   * @param {number} balanceMicros
   * @param {number} neededMicros
   */
  constructor(ownerId, balanceMicros, neededMicros) {
    super(
      `AI credits are used up ($${fromMicros(balanceMicros).toFixed(2)} left, this reply needs about ` +
        `$${fromMicros(neededMicros).toFixed(4)}). Top up to keep the room AI going.`,
    );
    this.status = 402;
    this.payload = {
      error: this.message,
      code: 'insufficient_credits',
      owner_id: ownerId,
      balance_usd: round4(fromMicros(balanceMicros)),
      needed_usd: round4(fromMicros(neededMicros)),
    };
  }
}

/**
 * @param {{
 *   store: WalletStore;
 *   app?: string;
 *   lowBalanceUsd?: number;
 *   defaultMarkupPct?: number;
 *   minTopupUsd?: number;
 *   onLowBalance?: (notice: { owner_id: string; balance_usd: number; app: string | null }) => void | Promise<void>;
 *   log?: Pick<Console, 'error'>;
 *   now?: () => Date;
 * }} options
 */
export function createWallet({
  store,
  app,
  lowBalanceUsd = 1,
  defaultMarkupPct = 0,
  minTopupUsd = 5,
  onLowBalance,
  log = console,
  now = () => new Date(),
}) {
  if (!store) throw new Error('createWallet: store is required');
  const appId = app ?? null;
  const lowMicros = toMicros(lowBalanceUsd);

  /** @param {string} ownerId */
  function requireOwner(ownerId) {
    if (typeof ownerId !== 'string' || !ownerId.trim()) {
      throw new Error('wallet: ownerId is required');
    }
  }

  /** @param {string} ref */
  function requireRef(ref) {
    if (typeof ref !== 'string' || !ref.trim()) {
      throw new Error('wallet: ref (idempotency key) is required');
    }
  }

  /** @param {string} ownerId */
  async function balance(ownerId) {
    requireOwner(ownerId);
    const w = await store.getWallet(ownerId);
    const micros = w?.balance_micros ?? 0;
    return {
      owner_id: ownerId,
      balance_usd: round6(fromMicros(micros)),
      balance_micros: micros,
      markup_pct: w ? clampMarkup(w.markup_pct) : clampMarkup(defaultMarkupPct),
      low: micros < lowMicros,
      empty: micros <= 0,
    };
  }

  /**
   * @param {string} ownerId
   * @param {number} markupPct
   */
  async function setMarkup(ownerId, markupPct) {
    requireOwner(ownerId);
    const row = await store.upsertWallet(ownerId, { markup_pct: clampMarkup(markupPct) });
    return { owner_id: ownerId, markup_pct: clampMarkup(row.markup_pct) };
  }

  /**
   * Pre-call check: is there enough for a reply of about `estimatedUsd` (before markup)?
   * Throws InsufficientFundsError (status 402) when not.
   *
   * @param {string} ownerId
   * @param {{ estimatedUsd: number }} opts
   */
  async function gate(ownerId, { estimatedUsd }) {
    const b = await balance(ownerId);
    const needed = priceWithMarkup(estimatedUsd, b.markup_pct).total_micros;
    if (b.balance_micros <= 0 || b.balance_micros < needed) {
      throw new InsufficientFundsError(ownerId, b.balance_micros, needed);
    }
    return b;
  }

  /**
   * Debit one AI call. Call it after the spend happened, with the provider's usage:
   * it always records (the balance may dip just below zero on the last reply),
   * and a repeated `ref` is a no-op.
   *
   * @param {{
   *   ownerId: string;
   *   ref: string;
   *   model: string;
   *   inputTokens?: number;
   *   outputTokens?: number;
   *   cacheReadTokens?: number;
   *   cacheWriteTokens?: number;
   *   costUsd?: number;
   *   meta?: Record<string, unknown>;
   * }} call
   */
  async function charge(call) {
    requireOwner(call.ownerId);
    requireRef(call.ref);
    const w = await store.getWallet(call.ownerId);
    const markupPct = w ? clampMarkup(w.markup_pct) : clampMarkup(defaultMarkupPct);
    const cost =
      typeof call.costUsd === 'number'
        ? call.costUsd
        : llmCallCostUsd({
            model: call.model,
            inputTokens: call.inputTokens,
            outputTokens: call.outputTokens,
            cacheReadTokens: call.cacheReadTokens,
            cacheWriteTokens: call.cacheWriteTokens,
          });
    const price = priceWithMarkup(cost, markupPct);
    const result = await store.applyEntry(
      {
        owner_id: call.ownerId,
        app: appId,
        kind: 'charge',
        amount_micros: -price.total_micros,
        cost_micros: price.cost_micros,
        markup_micros: price.markup_micros,
        markup_pct: price.markup_pct,
        ref: call.ref,
        meta: {
          model: call.model,
          input_tokens: call.inputTokens ?? 0,
          output_tokens: call.outputTokens ?? 0,
          cache_read_tokens: call.cacheReadTokens ?? 0,
          cache_write_tokens: call.cacheWriteTokens ?? 0,
          ...(call.meta ?? {}),
        },
      },
      { floorMicros: null },
    );
    if (result.status === 'applied') {
      await maybeNotifyLow(call.ownerId, result.balance_micros);
    }
    return {
      status: result.status,
      cost_usd: round6(fromMicros(price.cost_micros)),
      markup_usd: round6(fromMicros(price.markup_micros)),
      total_usd: round6(fromMicros(price.total_micros)),
      markup_pct: price.markup_pct,
      balance_usd: round6(fromMicros(result.balance_micros)),
      low: result.balance_micros < lowMicros,
      empty: result.balance_micros <= 0,
    };
  }

  /**
   * Credit a top-up. `ref` is the payment's id (Stripe Checkout session id), so a
   * webhook delivered twice credits once. `feeCents` is what the card network kept.
   *
   * @param {{
   *   ownerId: string;
   *   ref: string;
   *   grossCents: number;
   *   feeCents?: number;
   *   markupPct?: number;
   *   meta?: Record<string, unknown>;
   * }} topup
   */
  async function credit(topup) {
    requireOwner(topup.ownerId);
    requireRef(topup.ref);
    if (!Number.isInteger(topup.grossCents) || topup.grossCents <= 0) {
      throw new Error('wallet.credit: grossCents must be a positive integer');
    }
    const fee = Math.max(0, Math.min(topup.grossCents, Math.round(topup.feeCents ?? 0)));
    const netMicros = (topup.grossCents - fee) * 10_000;
    if (typeof topup.markupPct === 'number') {
      await store.upsertWallet(topup.ownerId, { markup_pct: clampMarkup(topup.markupPct) });
    }
    const result = await store.applyEntry(
      {
        owner_id: topup.ownerId,
        app: appId,
        kind: 'topup',
        amount_micros: netMicros,
        cost_micros: 0,
        markup_micros: 0,
        markup_pct: null,
        ref: topup.ref,
        meta: { gross_cents: topup.grossCents, fee_cents: fee, ...(topup.meta ?? {}) },
      },
      { floorMicros: null },
    );
    if (result.status === 'applied' && result.balance_micros >= lowMicros) {
      await store.upsertWallet(topup.ownerId, { low_notice_at: null });
    }
    return {
      status: result.status,
      credited_usd: round6(fromMicros(netMicros)),
      fee_usd: fee / 100,
      balance_usd: round6(fromMicros(result.balance_micros)),
    };
  }

  /**
   * Hand refund of unused balance (or a correction). Never takes the balance below zero.
   *
   * @param {{ ownerId: string; ref: string; amountUsd: number; reason?: string; kind?: 'refund' | 'adjust' }} r
   */
  async function refund(r) {
    requireOwner(r.ownerId);
    requireRef(r.ref);
    const micros = toMicros(r.amountUsd);
    if (micros <= 0) throw new Error('wallet.refund: amountUsd must be positive');
    const result = await store.applyEntry(
      {
        owner_id: r.ownerId,
        app: appId,
        kind: r.kind ?? 'refund',
        amount_micros: -micros,
        cost_micros: 0,
        markup_micros: 0,
        markup_pct: null,
        ref: r.ref,
        meta: { reason: r.reason ?? null },
      },
      { floorMicros: 0 },
    );
    if (result.status === 'insufficient') {
      throw new InsufficientFundsError(r.ownerId, result.balance_micros, micros);
    }
    return { status: result.status, balance_usd: round6(fromMicros(result.balance_micros)) };
  }

  /** Public running total: what markups have funded so far. */
  async function markupTotal() {
    if (typeof store.markupTotalMicros !== 'function') return null;
    return round2(fromMicros(await store.markupTotalMicros()));
  }

  /**
   * @param {string} ownerId
   * @param {number} balanceMicros
   */
  async function maybeNotifyLow(ownerId, balanceMicros) {
    if (balanceMicros >= lowMicros || !onLowBalance) return;
    try {
      const w = await store.getWallet(ownerId);
      if (w?.low_notice_at) return;
      await store.upsertWallet(ownerId, { low_notice_at: now().toISOString() });
      await onLowBalance({ owner_id: ownerId, balance_usd: round6(fromMicros(balanceMicros)), app: appId });
    } catch (err) {
      log.error('wallet: low-balance notice failed:', err);
    }
  }

  return {
    balance,
    setMarkup,
    gate,
    charge,
    credit,
    refund,
    markupTotal,
    history: (/** @type {string} */ ownerId, /** @type {{ limit?: number }} */ opts) =>
      store.listEntries(ownerId, opts),
    minTopupUsd,
  };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}
function round4(n) {
  return Math.round(n * 10_000) / 10_000;
}
function round6(n) {
  return Math.round(n * 1_000_000) / 1_000_000;
}
