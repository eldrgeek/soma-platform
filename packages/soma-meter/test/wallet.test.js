import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createWallet,
  createMemoryWalletStore,
  createFileWalletStore,
  createSupabaseWalletStore,
  priceWithMarkup,
  clampMarkup,
  stripeFeeCents,
  llmCallCostUsd,
  costUsd,
  InsufficientFundsError,
  createTopupCheckout,
  verifyStripeSignature,
  handleStripeWebhook,
} from '../src/index.js';

const silent = { error() {} };

// ── pricing ────────────────────────────────────────────────────────────────

test('llmCallCostUsd prices Opus 5.5 at $4/$20 and matches the measured room AI reply', () => {
  // SR measured 810 replies: 5.06M in, 173k out = $23.69 (2.9c each).
  const total = llmCallCostUsd({ model: 'claude-opus-5-5', inputTokens: 5_060_000, outputTokens: 173_000 });
  assert.ok(Math.abs(total - 23.7) < 0.02, `got ${total}`);
});

test('llmCallCostUsd counts cache reads and writes at their own rates', () => {
  const c = llmCallCostUsd({
    model: 'claude-opus-5-5',
    cacheReadTokens: 1_000_000,
    cacheWriteTokens: 1_000_000,
  });
  assert.equal(Math.round(c * 100) / 100, 0.2 + 5.0);
});

test('exact model ids beat the family prefix; older opus keeps PlayMaker rates', () => {
  assert.equal(costUsd('llm_input_tokens', 1_000_000, 'claude-opus-5-5'), 4);
  assert.equal(costUsd('llm_input_tokens', 1_000_000, 'claude-opus-4-8'), 5);
  assert.equal(costUsd('llm_output_tokens', 1_000_000, 'claude-haiku-5-5'), 0.5);
});

test('priceWithMarkup: 0% is cost rounded up, 50% adds half, never below cost', () => {
  assert.deepEqual(priceWithMarkup(0.029, 0), {
    cost_micros: 29_000,
    markup_micros: 0,
    total_micros: 29_000,
    markup_pct: 0,
  });
  assert.equal(priceWithMarkup(0.029, 50).total_micros, 43_500);
  assert.equal(priceWithMarkup(0.0000001, 0).cost_micros, 1);
  assert.equal(priceWithMarkup(-1, 50).total_micros, 0);
});

test('clampMarkup: negatives and junk are 0, capped at 1000%', () => {
  assert.equal(clampMarkup(-5), 0);
  assert.equal(clampMarkup('abc'), 0);
  assert.equal(clampMarkup('25'), 25);
  assert.equal(clampMarkup(99999), 1000);
});

test('stripeFeeCents: 2.9% + 30c, never more than the payment', () => {
  assert.equal(stripeFeeCents(500), 45);
  assert.equal(stripeFeeCents(2000), 88);
  assert.equal(stripeFeeCents(20), 20);
  assert.equal(stripeFeeCents(0), 0);
});

// ── wallet ─────────────────────────────────────────────────────────────────

function newWallet(extra = {}) {
  const store = createMemoryWalletStore();
  return { store, wallet: createWallet({ store, app: 'soma-rooms', log: silent, ...extra }) };
}

test('top-up credits net of the card fee and sets the markup chosen at checkout', async () => {
  const { wallet } = newWallet();
  const r = await wallet.credit({ ownerId: 'ana', ref: 'stripe:cs_1', grossCents: 500, feeCents: 45, markupPct: 50 });
  assert.equal(r.status, 'applied');
  assert.equal(r.credited_usd, 4.55);
  const b = await wallet.balance('ana');
  assert.equal(b.balance_usd, 4.55);
  assert.equal(b.markup_pct, 50);
});

test('the same top-up delivered twice credits once', async () => {
  const { wallet } = newWallet();
  await wallet.credit({ ownerId: 'ana', ref: 'stripe:cs_1', grossCents: 500 });
  const again = await wallet.credit({ ownerId: 'ana', ref: 'stripe:cs_1', grossCents: 500 });
  assert.equal(again.status, 'duplicate');
  assert.equal((await wallet.balance('ana')).balance_usd, 5);
});

test('charge debits cost + markup and records both parts', async () => {
  const { wallet } = newWallet();
  await wallet.credit({ ownerId: 'ana', ref: 't1', grossCents: 500, markupPct: 50 });
  const r = await wallet.charge({
    ownerId: 'ana',
    ref: 'call-1',
    model: 'claude-opus-5-5',
    inputTokens: 6200,
    outputTokens: 210,
    meta: { room: 'r1' },
  });
  // 6200*4/1e6 + 210*20/1e6 = 0.0248 + 0.0042 = 0.029
  assert.equal(r.cost_usd, 0.029);
  assert.equal(r.markup_usd, 0.0145);
  assert.equal(r.total_usd, 0.0435);
  assert.equal(r.balance_usd, 4.9565);
  const [entry] = await wallet.history('ana', { limit: 1 });
  assert.equal(entry.kind, 'charge');
  assert.equal(entry.meta.room, 'r1');
  assert.equal(entry.markup_micros, 14_500);
  assert.equal(await wallet.markupTotal(), 0.01);
});

test('a retried charge (same ref) is not billed twice', async () => {
  const { wallet } = newWallet();
  await wallet.credit({ ownerId: 'ana', ref: 't1', grossCents: 500 });
  await wallet.charge({ ownerId: 'ana', ref: 'call-1', model: 'claude-opus-5-5', costUsd: 0.03 });
  const again = await wallet.charge({ ownerId: 'ana', ref: 'call-1', model: 'claude-opus-5-5', costUsd: 0.03 });
  assert.equal(again.status, 'duplicate');
  assert.equal((await wallet.balance('ana')).balance_usd, 4.97);
});

test('gate refuses an empty wallet and one that cannot cover the estimate', async () => {
  const { wallet } = newWallet();
  await assert.rejects(wallet.gate('nobody', { estimatedUsd: 0.03 }), (err) => {
    assert.ok(err instanceof InsufficientFundsError);
    assert.equal(err.status, 402);
    assert.equal(err.payload.code, 'insufficient_credits');
    return true;
  });
  await wallet.credit({ ownerId: 'ana', ref: 't1', grossCents: 500 });
  await wallet.setMarkup('ana', 100);
  await wallet.charge({ ownerId: 'ana', ref: 'big', model: 'x', costUsd: 2.49 }); // 4.98 with 100%
  await assert.rejects(wallet.gate('ana', { estimatedUsd: 0.03 }), InsufficientFundsError);
  await wallet.gate('ana', { estimatedUsd: 0.005 }); // 0.01 needed, 0.02 left
});

test('charge after the spend always records, even past zero', async () => {
  const { wallet } = newWallet();
  await wallet.credit({ ownerId: 'ana', ref: 't1', grossCents: 500 });
  const r = await wallet.charge({ ownerId: 'ana', ref: 'c', model: 'x', costUsd: 5.01 });
  assert.equal(r.status, 'applied');
  assert.equal(r.empty, true);
  assert.ok(r.balance_usd < 0);
});

test('low-balance notice fires once per top-up cycle', async () => {
  /** @type {unknown[]} */
  const notices = [];
  const { wallet } = newWallet({ onLowBalance: (n) => notices.push(n) });
  await wallet.credit({ ownerId: 'ana', ref: 't1', grossCents: 500 });
  await wallet.charge({ ownerId: 'ana', ref: 'c1', model: 'x', costUsd: 4.2 });
  await wallet.charge({ ownerId: 'ana', ref: 'c2', model: 'x', costUsd: 0.1 });
  assert.equal(notices.length, 1);
  assert.equal(/** @type {any} */ (notices[0]).owner_id, 'ana');
  await wallet.credit({ ownerId: 'ana', ref: 't2', grossCents: 500 });
  await wallet.charge({ ownerId: 'ana', ref: 'c3', model: 'x', costUsd: 5 });
  assert.equal(notices.length, 2);
});

test('refund never takes the balance below zero', async () => {
  const { wallet } = newWallet();
  await wallet.credit({ ownerId: 'ana', ref: 't1', grossCents: 500 });
  await assert.rejects(wallet.refund({ ownerId: 'ana', ref: 'r1', amountUsd: 6 }), InsufficientFundsError);
  const r = await wallet.refund({ ownerId: 'ana', ref: 'r2', amountUsd: 5, reason: 'asked' });
  assert.equal(r.balance_usd, 0);
});

test('concurrent charges on the memory store do not lose updates', async () => {
  const { wallet } = newWallet();
  await wallet.credit({ ownerId: 'ana', ref: 't1', grossCents: 1000 });
  await Promise.all(
    Array.from({ length: 50 }, (_, i) =>
      wallet.charge({ ownerId: 'ana', ref: `c${i}`, model: 'x', costUsd: 0.1 }),
    ),
  );
  assert.equal((await wallet.balance('ana')).balance_usd, 5);
});

test('missing owner or ref is an error, not a silent charge', async () => {
  const { wallet } = newWallet();
  await assert.rejects(wallet.charge({ ownerId: '', ref: 'x', model: 'x', costUsd: 1 }));
  await assert.rejects(wallet.charge({ ownerId: 'ana', ref: '', model: 'x', costUsd: 1 }));
  await assert.rejects(wallet.credit({ ownerId: 'ana', ref: 'x', grossCents: 1.5 }));
});

test('file store survives a restart with the same balances and refs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wallet-'));
  const path = join(dir, 'state', 'wallet.json');
  const w1 = createWallet({ store: await createFileWalletStore({ path }), log: silent });
  await w1.credit({ ownerId: 'ana', ref: 't1', grossCents: 500, markupPct: 25 });
  await w1.charge({ ownerId: 'ana', ref: 'c1', model: 'claude-opus-5-5', costUsd: 0.04 });
  const w2 = createWallet({ store: await createFileWalletStore({ path }), log: silent });
  const b = await w2.balance('ana');
  assert.equal(b.balance_usd, 4.95);
  assert.equal(b.markup_pct, 25);
  assert.equal((await w2.charge({ ownerId: 'ana', ref: 'c1', model: 'x', costUsd: 0.04 })).status, 'duplicate');
  const onDisk = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(onDisk.entries.length, 2);
});

test('supabase store calls wallet_apply with the entry and reads the result', async () => {
  /** @type {any[]} */
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : null });
    if (url.includes('/rpc/wallet_apply')) {
      return new Response(JSON.stringify({ status: 'applied', balance_micros: '4956500', entry: null }));
    }
    if (url.includes('/rest/v1/wallets')) {
      return new Response(JSON.stringify([{ owner_id: 'ana', balance_micros: '5000000', markup_pct: '50', low_notice_at: null }]));
    }
    return new Response('null');
  };
  const store = createSupabaseWalletStore({ url: 'https://x.supabase.co/', serviceKey: 'k', fetch: fakeFetch });
  const wallet = createWallet({ store, app: 'soma-rooms', log: silent });
  const r = await wallet.charge({ ownerId: 'ana', ref: 'call-1', model: 'claude-opus-5-5', costUsd: 0.029 });
  assert.equal(r.balance_usd, 4.9565);
  const apply = calls.find((c) => c.url.includes('wallet_apply'));
  assert.equal(apply.body.p_amount_micros, -43_500);
  assert.equal(apply.body.p_markup_micros, 14_500);
  assert.equal(apply.body.p_floor_micros, null);
  assert.equal(apply.body.p_app, 'soma-rooms');
});

// ── Stripe ─────────────────────────────────────────────────────────────────

const WHSEC = 'whsec_test_123';
function signed(payloadObj, t = 1_800_000_000) {
  const payload = JSON.stringify(payloadObj);
  const sig = createHmac('sha256', WHSEC).update(`${t}.${payload}`).digest('hex');
  return { payload, header: `t=${t},v1=${sig}`, nowSec: t + 5 };
}

function completedEvent(over = {}) {
  return {
    type: 'checkout.session.completed',
    livemode: false,
    data: {
      object: {
        id: 'cs_test_1',
        amount_total: 1000,
        currency: 'usd',
        payment_status: 'paid',
        client_reference_id: 'ana',
        metadata: { purpose: 'soma_wallet_topup', owner_id: 'ana', markup_pct: '50' },
        ...over,
      },
    },
  };
}

test('verifyStripeSignature accepts a good signature and rejects tampering and old stamps', () => {
  const s = signed({ a: 1 });
  assert.equal(verifyStripeSignature({ ...s, secret: WHSEC }), true);
  assert.equal(verifyStripeSignature({ ...s, payload: '{"a":2}', secret: WHSEC }), false);
  assert.equal(verifyStripeSignature({ ...s, secret: 'whsec_other' }), false);
  assert.equal(verifyStripeSignature({ ...s, nowSec: s.nowSec + 1000, secret: WHSEC }), false);
  assert.equal(verifyStripeSignature({ ...s, header: 't=1', secret: WHSEC }), false);
});

test('webhook credits a paid top-up once, net of the fee, with the chosen markup', async () => {
  const { wallet } = newWallet();
  const s = signed(completedEvent());
  const first = await handleStripeWebhook({ wallet, webhookSecret: WHSEC, ...s });
  assert.equal(first.statusCode, 200);
  const again = await handleStripeWebhook({ wallet, webhookSecret: WHSEC, ...s });
  assert.equal(/** @type {any} */ (again.body.credited).status, 'duplicate');
  const b = await wallet.balance('ana');
  assert.equal(b.balance_usd, 9.41); // $10 - (29c + 30c)
  assert.equal(b.markup_pct, 50);
});

test('webhook ignores unpaid sessions and other products, refuses bad signatures', async () => {
  const { wallet } = newWallet();
  const unpaid = signed(completedEvent({ payment_status: 'unpaid' }));
  assert.equal((await handleStripeWebhook({ wallet, webhookSecret: WHSEC, ...unpaid })).statusCode, 200);
  const other = signed(completedEvent({ metadata: { purpose: 'something_else' } }));
  assert.equal((await handleStripeWebhook({ wallet, webhookSecret: WHSEC, ...other })).statusCode, 200);
  const bad = signed(completedEvent());
  bad.header = bad.header.replace(/v1=./, 'v1=0');
  assert.equal((await handleStripeWebhook({ wallet, webhookSecret: WHSEC, ...bad })).statusCode, 400);
  assert.equal((await wallet.balance('ana')).balance_usd, 0);
});

test('createTopupCheckout sends a one-off USD payment and refuses live keys by default', async () => {
  /** @type {any} */
  let sent;
  const fakeFetch = async (url, init) => {
    sent = { url, init };
    return new Response(JSON.stringify({ id: 'cs_test_9', url: 'https://checkout.stripe.com/c/pay/cs_test_9' }));
  };
  const s = await createTopupCheckout({
    secretKey: 'sk_test_abc',
    ownerId: 'ana',
    amountUsd: 10,
    markupPct: 50,
    app: 'soma-rooms',
    successUrl: 'https://rooms.example/ok',
    cancelUrl: 'https://rooms.example/no',
    fetch: fakeFetch,
  });
  assert.equal(s.id, 'cs_test_9');
  const body = new URLSearchParams(sent.init.body);
  assert.equal(sent.url, 'https://api.stripe.com/v1/checkout/sessions');
  assert.equal(body.get('mode'), 'payment');
  assert.equal(body.get('line_items[0][price_data][unit_amount]'), '1000');
  assert.equal(body.get('metadata[owner_id]'), 'ana');
  assert.equal(body.get('metadata[markup_pct]'), '50');
  assert.equal(body.get('customer'), null);

  await assert.rejects(
    createTopupCheckout({ secretKey: 'sk_live_x', ownerId: 'ana', amountUsd: 10, successUrl: 'a', cancelUrl: 'b', fetch: fakeFetch }),
    /live key refused/,
  );
  await assert.rejects(
    createTopupCheckout({ secretKey: 'sk_test_x', ownerId: 'ana', amountUsd: 4.99, successUrl: 'a', cancelUrl: 'b', fetch: fakeFetch }),
    /between \$5/,
  );
});
