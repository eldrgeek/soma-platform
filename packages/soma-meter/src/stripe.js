import { createHmac, timingSafeEqual } from 'node:crypto';
import { stripeFeeCents, clampMarkup } from './wallet.js';

/**
 * Stripe Checkout top-ups for the wallet, with no Stripe SDK: one form-encoded
 * POST to create a session, and signature checking for the webhook.
 *
 * Live keys are refused unless the caller passes `allowLive: true`. Mike has not
 * said yes to taking money yet (Tier C); test-mode keys (sk_test_…) work now.
 */

const STRIPE_API = 'https://api.stripe.com/v1';

/**
 * @param {Record<string, string | number | undefined | null>} fields
 */
function form(fields) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined && v !== null) p.append(k, String(v));
  }
  return p.toString();
}

/** @param {string} key */
function assertKeyMode(key, allowLive) {
  if (typeof key !== 'string' || !/^(sk|rk)_(test|live)_/.test(key)) {
    throw new Error('stripe: secretKey must be a Stripe secret or restricted key');
  }
  if (/_live_/.test(key) && !allowLive) {
    throw new Error('stripe: live key refused (allowLive not set). Taking real money needs Mike\'s yes.');
  }
}

/**
 * Create a Checkout Session for a one-off top-up. No customer or card is kept.
 *
 * @param {{
 *   secretKey: string;
 *   ownerId: string;
 *   amountUsd: number;
 *   markupPct?: number;
 *   app?: string;
 *   successUrl: string;
 *   cancelUrl: string;
 *   productName?: string;
 *   description?: string;
 *   minUsd?: number;
 *   maxUsd?: number;
 *   allowLive?: boolean;
 *   fetch?: typeof fetch;
 * }} opts
 * @returns {Promise<{ id: string; url: string }>}
 */
export async function createTopupCheckout(opts) {
  assertKeyMode(opts.secretKey, opts.allowLive === true);
  const min = opts.minUsd ?? 5;
  const max = opts.maxUsd ?? 500;
  const cents = Math.round(opts.amountUsd * 100);
  if (!Number.isFinite(cents) || cents < min * 100 || cents > max * 100) {
    throw new Error(`stripe: top-up must be between $${min} and $${max}`);
  }
  if (!opts.ownerId) throw new Error('stripe: ownerId is required');
  const markup = clampMarkup(opts.markupPct ?? 0);
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const body = form({
    mode: 'payment',
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
    client_reference_id: opts.ownerId,
    'line_items[0][quantity]': 1,
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': cents,
    'line_items[0][price_data][product_data][name]': opts.productName ?? 'SOMA AI credits',
    'line_items[0][price_data][product_data][description]': opts.description,
    'metadata[purpose]': 'soma_wallet_topup',
    'metadata[owner_id]': opts.ownerId,
    'metadata[app]': opts.app,
    'metadata[markup_pct]': markup,
    'payment_intent_data[metadata][purpose]': 'soma_wallet_topup',
    'payment_intent_data[metadata][owner_id]': opts.ownerId,
  });
  const resp = await fetchImpl(`${STRIPE_API}/checkout/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });
  const json = await resp.json();
  if (!resp.ok) {
    throw new Error(`stripe: checkout session failed (${resp.status}): ${json?.error?.message ?? 'unknown'}`);
  }
  return { id: json.id, url: json.url };
}

/**
 * Verify a Stripe-Signature header against the raw request body.
 *
 * @param {{ payload: string; header: string | undefined; secret: string; toleranceSec?: number; nowSec?: number }} o
 * @returns {boolean}
 */
export function verifyStripeSignature({ payload, header, secret, toleranceSec = 300, nowSec }) {
  if (!header || !secret || typeof payload !== 'string') return false;
  let t = '';
  /** @type {string[]} */
  const sigs = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't') t = v;
    else if (k === 'v1') sigs.push(v);
  }
  const ts = Number(t);
  if (!t || !Number.isFinite(ts) || sigs.length === 0) return false;
  const now = nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > toleranceSec) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${payload}`, 'utf8').digest();
  return sigs.some((s) => {
    if (!/^[0-9a-f]+$/i.test(s)) return false;
    const got = Buffer.from(s, 'hex');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

/**
 * Turn a verified webhook into a wallet credit. Credits on
 * checkout.session.completed (when paid) and checkout.session.async_payment_succeeded;
 * everything else is acknowledged and ignored. Safe to receive twice.
 *
 * @param {{
 *   wallet: ReturnType<typeof import('./wallet.js').createWallet>;
 *   payload: string;
 *   header: string | undefined;
 *   webhookSecret: string;
 *   fee?: { pct?: number; fixedCents?: number };
 *   nowSec?: number;
 * }} o
 * @returns {Promise<{ statusCode: number; body: Record<string, unknown> }>}
 */
export async function handleStripeWebhook(o) {
  if (!verifyStripeSignature({ payload: o.payload, header: o.header, secret: o.webhookSecret, nowSec: o.nowSec })) {
    return { statusCode: 400, body: { error: 'bad signature' } };
  }
  /** @type {any} */
  let event;
  try {
    event = JSON.parse(o.payload);
  } catch {
    return { statusCode: 400, body: { error: 'bad json' } };
  }
  const type = event?.type;
  const session = event?.data?.object;
  const isTopup = session?.metadata?.purpose === 'soma_wallet_topup';
  const paidNow =
    (type === 'checkout.session.completed' && session?.payment_status === 'paid') ||
    type === 'checkout.session.async_payment_succeeded';
  if (!isTopup || !paidNow) {
    return { statusCode: 200, body: { ignored: type ?? 'unknown' } };
  }
  const ownerId = session.metadata.owner_id || session.client_reference_id;
  const gross = Number(session.amount_total);
  if (!ownerId || !Number.isInteger(gross) || gross <= 0 || session.currency !== 'usd') {
    return { statusCode: 400, body: { error: 'top-up session missing owner, amount or usd' } };
  }
  const markup = session.metadata.markup_pct;
  const result = await o.wallet.credit({
    ownerId,
    ref: `stripe:${session.id}`,
    grossCents: gross,
    feeCents: stripeFeeCents(gross, o.fee),
    markupPct: markup === undefined || markup === '' ? undefined : clampMarkup(markup),
    meta: { stripe_session: session.id, payment_intent: session.payment_intent ?? null, livemode: !!event.livemode },
  });
  return { statusCode: 200, body: { credited: result } };
}
