# @soma/meter

**Usage metering** for SOMA apps: pre-spend cap gate (`gateSpend`), `usage_events` writes (`recordUsage`), and helpers (`usageSummary`, `hasActiveEntitlement`). Pure cap math (`decideSpend`, `CapError`) and pricing (`costUsd`, `PRICING`) are exported for tests and estimates.

Extracted from PlayMaker (`netlify/functions/lib/metering.ts`, `pricing.ts`). PlayMaker will adopt this package in a follow-up bead; this repo ships the engine only.

## Netlify function example

```js
import { createMeter, createSupabaseRestStore, costUsd } from '@soma/meter';

const store = createSupabaseRestStore({
  url: process.env.SUPABASE_URL,
  serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
});
const meter = createMeter({ store, app: 'playmaker', log: console });

export async function handler(event) {
  const user = await requireUser(event);
  const estimated = costUsd('tts_chars', text.length);
  const ctx = await meter.gateSpend(user, { capabilityId: 'stage-read', estimatedUsd: estimated });
  const audio = await synthesize(text);
  await meter.recordUsage(ctx, { capabilityId: 'stage-read', kind: 'tts_chars', provider: 'elevenlabs', amount: text.length });
  return { statusCode: 200, body: audio };
}
```

## Exports

| Export | Role |
|--------|------|
| `createMeter({ store, app?, log? })` | `{ gateSpend, gateSpendForUserId, recordUsage, usageSummary, hasActiveEntitlement }` |
| `createSupabaseRestStore({ url, serviceKey, fetch?, ensureEntitlementRpc? })` | PostgREST store (no env reads) |
| `decideSpend(input)` | Pure cap decision |
| `CapError` | 402-style cap payload (`status`, `payload`) |
| `billingUserId(user)` | OBO principal rule (`actingFor ?? id`) |
| `costUsd(kind, amount, model?)` | Dollar cost at write time |
| `estimateTtsUsd(chars)` | Pre-spend TTS estimate |
| `estimateConvaiUsd(maxDurationSeconds)` | Pre-spend Convai worst-case estimate |
| `estimateLlmUsd(inputChars, maxOutputTokens, model?)` | Pre-spend LLM worst-case estimate |
| `estimateWebSearchUsd(maxUses)` | Pre-spend web_search estimate |
| `PRICING` | Rate table (same numbers as PlayMaker `pricing.ts`) |
| `USAGE_KINDS` | All supported `kind` values |

Inject `store` with `{ resolveBillingSubject, resolveEntitlement, monthToDateBillable, insertUsageEvent }`. PlayMaker-era stores may still expose `resolveStudioId` instead; `createMeter` adapts that name in one place. `createSupabaseRestStore` exposes both names as the same function. Optional `studioUsageMtd` on the store powers full `usageSummary` rollups.

Reference SQL (already live in the shared project for `playmaker`) lives in [`sql/schema.sql`](sql/schema.sql).

## Wallet: prepaid AI credits (brokered room AI)

_Added 2026-12-17 by Claude (Opus 5.5, @SS thread "SS: Add wallet and credits for room AI") for mail projects-meta#1109 from @SR; extends sp-z67 / projects-meta#31. Design: soma-rooms PR #161, `docs/SPREAD-AND-AI-PAY.md` sections 3-4._

A person tops up a balance (minimum $5) with Stripe Checkout, no card kept. Each brokered AI reply is charged **what it cost us at list price plus the markup the owner chose** (0%, 50%, any number up to 1000%). The wallet is credited with what actually arrives after the card fee, so 0% markup never loses money. Money is integer micro-dollars; every change is one row in an append-only ledger, idempotent on `ref`.

**Not live.** Taking real money is Mike's call (Tier C). `createTopupCheckout` refuses an `sk_live_` key unless the caller passes `allowLive: true`, and `sql/wallet.sql` is not applied to the shared project.

```js
import { createWallet, createFileWalletStore, InsufficientFundsError } from '@soma/meter';

const wallet = createWallet({
  store: await createFileWalletStore({ path: '/opt/soma-rooms-v1/state/wallet.json' }),
  app: 'soma-rooms',
  lowBalanceUsd: 1,
  onLowBalance: ({ owner_id, balance_usd }) => notifyOwner(owner_id, balance_usd),
});

// Before the call: is there enough for a ~3c reply (plus the owner's markup)?
try {
  await wallet.gate(roomOwnerId, { estimatedUsd: 0.03 });
} catch (err) {
  if (err instanceof InsufficientFundsError) return fallBackToStarter(err.payload); // 402
  throw err;
}
const msg = await anthropic.messages.create({ model: 'claude-opus-5-5', /* ... */ });
// After the call: debit from the provider's usage. Same ref twice = charged once.
const r = await wallet.charge({
  ownerId: roomOwnerId,
  ref: `room:${roomId}:${msg.id}`,
  model: msg.model,
  inputTokens: msg.usage.input_tokens,
  outputTokens: msg.usage.output_tokens,
  cacheReadTokens: msg.usage.cache_read_input_tokens,
  cacheWriteTokens: msg.usage.cache_creation_input_tokens,
  meta: { room: roomId, asked_by: memberId },
});
// r = { status, cost_usd, markup_usd, total_usd, markup_pct, balance_usd, low, empty }
```

Top-ups, from a server route and a webhook route (raw body, not parsed JSON):

```js
import { createTopupCheckout, handleStripeWebhook } from '@soma/meter';

const { url } = await createTopupCheckout({
  secretKey: process.env.STRIPE_SECRET_KEY, // sk_test_ until Mike says yes
  ownerId, amountUsd: 10, markupPct: 50, app: 'soma-rooms',
  successUrl: 'https://…/credits?ok=1', cancelUrl: 'https://…/credits',
});
// redirect to url

const res = await handleStripeWebhook({
  wallet, payload: rawBody, header: req.headers['stripe-signature'],
  webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
});
// res.statusCode 200 credits once on checkout.session.completed (paid) or async_payment_succeeded
```

| Export | Role |
|--------|------|
| `createWallet({ store, app?, lowBalanceUsd?, defaultMarkupPct?, onLowBalance? })` | `{ balance, setMarkup, gate, charge, credit, refund, markupTotal, history }` |
| `createMemoryWalletStore()` | Tests, one-process demos |
| `createFileWalletStore({ path })` | One JSON file, single process: the local wallet a room server runs before the shared tables exist. Same row shape as the tables. |
| `createSupabaseWalletStore({ url, serviceKey })` | `wallets` + `wallet_ledger` via the `wallet_apply` / `wallet_upsert` RPCs in [`sql/wallet.sql`](sql/wallet.sql) (row lock per owner) |
| `llmCallCostUsd({ model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens })` | List-price cost of one call (`MODEL_PRICES`: Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 5.5 $0.10/$0.50, Fable 5.2 $8/$40; cache writes 1.25x input) |
| `priceWithMarkup(costUsd, pct)` | `{ cost_micros, markup_micros, total_micros }`, rounded up to the micro-dollar |
| `stripeFeeCents(gross)` | 2.9% + 30c |
| `createTopupCheckout`, `verifyStripeSignature`, `handleStripeWebhook` | Stripe Checkout with plain `fetch` (no SDK) |
| `InsufficientFundsError` | `status` 402, `payload.code = 'insufficient_credits'` |

`markupTotal()` is the public "what markups have funded" number for the top-up page. `scripts/wallet-sql-check.sql` exercises the SQL on a scratch Postgres.

## Tests

```bash
cd packages/soma-meter && npm test
```
