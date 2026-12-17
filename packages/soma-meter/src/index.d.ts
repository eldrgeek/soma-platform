export type BillingMode = 'platform_subscription' | 'platform_metered' | 'byok';

export type UsageKind =
  | 'tts_chars'
  | 'llm_input_tokens'
  | 'llm_output_tokens'
  | 'images'
  | 'convai_minutes'
  | 'web_searches';

export interface EntitlementRow {
  id: string;
  billing_mode: BillingMode;
  plan_id: string | null;
  monthly_cap_usd: number | string;
  status: string;
}

export interface StudioUsageMtdRow {
  billable_usd?: number | string;
  cost_usd?: number | string;
  tts_chars?: number | string;
  llm_tokens?: number | string;
}

export interface MeterStore {
  resolveBillingSubject: (userId: string, requested?: string) => Promise<string | null>;
  resolveStudioId?: (userId: string, requested?: string) => Promise<string | null>;
  resolveEntitlement: (studioId: string) => Promise<EntitlementRow | null>;
  monthToDateBillable: (studioId: string) => Promise<number>;
  insertUsageEvent: (row: Record<string, unknown>) => Promise<void>;
  studioUsageMtd?: (studioId: string) => Promise<StudioUsageMtdRow>;
}

export interface MeterUser {
  id: string;
  actingFor?: string;
  email?: string | null;
  token?: string;
}

export interface SpendContext {
  studioId: string;
  subscriberId: string;
  entitlementId: string | null;
  billingMode: BillingMode;
  planId: string | null;
  capUsd: number;
  mtdUsd: number;
  degraded: boolean;
}

export interface GateSpendOptions {
  capabilityId: string;
  estimatedUsd: number;
  studioId?: string;
}

export interface RecordUsageInput {
  capabilityId: string;
  kind: UsageKind;
  provider: string;
  amount: number;
  ref?: string;
  model?: string;
}

export interface UsageSummary {
  studio_id: string;
  plan_id: string | null;
  billing_mode: BillingMode;
  status: string;
  cap_usd: number;
  mtd_usd: number;
  remaining_usd: number;
  blocked: boolean;
  tts_chars: number;
  llm_tokens: number;
}

export interface Meter {
  gateSpend: (user: MeterUser, opts: GateSpendOptions) => Promise<SpendContext>;
  gateSpendForUserId: (userId: string, opts: GateSpendOptions) => Promise<SpendContext>;
  recordUsage: (ctx: SpendContext, usage: RecordUsageInput) => Promise<void>;
  usageSummary: (user: MeterUser, studioId?: string) => Promise<UsageSummary | null>;
  hasActiveEntitlement: (user: MeterUser, studioId?: string) => Promise<boolean>;
}

export class CapError extends Error {
  constructor(mtdUsd: number, capUsd: number, estimatedUsd: number);
  status: number;
  payload: {
    error: string;
    code: string;
    mtd_usd: number;
    cap_usd: number;
    estimated_usd: number;
  };
}

export function decideSpend(input: {
  mtdUsd: number;
  capUsd: number;
  estimatedUsd: number;
  billingMode: BillingMode;
  status: string;
}): { allowed: boolean; reason?: string };

export declare const USAGE_KINDS: readonly UsageKind[];

export declare const PRICING: {
  tts_per_1k_chars: number;
  llm_input_per_mtok: number;
  llm_output_per_mtok: number;
  image_per_image: number;
  convai_per_minute: number;
  web_search_per_search: number;
};

export function costUsd(kind: UsageKind, amount: number, model?: string): number;
export function estimateTtsUsd(chars: number): number;
export function estimateConvaiUsd(maxDurationSeconds: number): number;
export function estimateLlmUsd(
  inputChars: number,
  maxOutputTokens: number,
  model?: string,
): number;
export function estimateWebSearchUsd(maxUses: number): number;

export function billingUserId(user: { id: string; actingFor?: string }): string;
export function normalizeStore(store: MeterStore | Record<string, unknown>): MeterStore;
export function createMeter(options: {
  store: MeterStore | null;
  app?: string;
  log?: Pick<Console, 'error'>;
}): Meter;

export function createSupabaseRestStore(options: {
  url: string;
  serviceKey: string;
  fetch?: typeof fetch;
  ensureEntitlementRpc?: string;
}): MeterStore;

// ── Pricing per call ────────────────────────────────────────────────────────

export const MODEL_PRICES: Record<string, { inPerMtok: number; outPerMtok: number; cacheReadPerMtok: number }>;
export const CACHE_WRITE_MULTIPLIER: number;
export function llmCallCostUsd(call: {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}): number;

// ── Wallet (prepaid AI credits) ─────────────────────────────────────────────

export type LedgerKind = 'topup' | 'charge' | 'refund' | 'adjust';

export interface LedgerEntry {
  id: string;
  owner_id: string;
  app: string | null;
  kind: LedgerKind;
  amount_micros: number;
  cost_micros: number;
  markup_micros: number;
  markup_pct: number | null;
  ref: string;
  meta: Record<string, unknown>;
  created_at: string;
}

export interface WalletRow {
  owner_id: string;
  balance_micros: number;
  markup_pct: number;
  low_notice_at: string | null;
}

export interface ApplyResult {
  status: 'applied' | 'duplicate' | 'insufficient';
  balance_micros: number;
  entry: LedgerEntry | null;
}

export interface WalletStore {
  getWallet(ownerId: string): Promise<WalletRow | null>;
  upsertWallet(
    ownerId: string,
    patch: Partial<Pick<WalletRow, 'markup_pct' | 'low_notice_at'>>,
  ): Promise<WalletRow>;
  applyEntry(
    entry: Omit<LedgerEntry, 'id' | 'created_at'>,
    opts: { floorMicros: number | null },
  ): Promise<ApplyResult>;
  listEntries(ownerId: string, opts?: { limit?: number }): Promise<LedgerEntry[]>;
  markupTotalMicros?(): Promise<number>;
}

export interface WalletBalance {
  owner_id: string;
  balance_usd: number;
  balance_micros: number;
  markup_pct: number;
  low: boolean;
  empty: boolean;
}

export interface ChargeResult {
  status: ApplyResult['status'];
  cost_usd: number;
  markup_usd: number;
  total_usd: number;
  markup_pct: number;
  balance_usd: number;
  low: boolean;
  empty: boolean;
}

export interface Wallet {
  balance(ownerId: string): Promise<WalletBalance>;
  setMarkup(ownerId: string, markupPct: number): Promise<{ owner_id: string; markup_pct: number }>;
  gate(ownerId: string, opts: { estimatedUsd: number }): Promise<WalletBalance>;
  charge(call: {
    ownerId: string;
    ref: string;
    model: string;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    costUsd?: number;
    meta?: Record<string, unknown>;
  }): Promise<ChargeResult>;
  credit(topup: {
    ownerId: string;
    ref: string;
    grossCents: number;
    feeCents?: number;
    markupPct?: number;
    meta?: Record<string, unknown>;
  }): Promise<{ status: ApplyResult['status']; credited_usd: number; fee_usd: number; balance_usd: number }>;
  refund(r: {
    ownerId: string;
    ref: string;
    amountUsd: number;
    reason?: string;
    kind?: 'refund' | 'adjust';
  }): Promise<{ status: ApplyResult['status']; balance_usd: number }>;
  markupTotal(): Promise<number | null>;
  history(ownerId: string, opts?: { limit?: number }): Promise<LedgerEntry[]>;
  minTopupUsd: number;
}

export function createWallet(options: {
  store: WalletStore;
  app?: string;
  lowBalanceUsd?: number;
  defaultMarkupPct?: number;
  minTopupUsd?: number;
  onLowBalance?: (notice: { owner_id: string; balance_usd: number; app: string | null }) => void | Promise<void>;
  log?: Pick<Console, 'error'>;
  now?: () => Date;
}): Wallet;

export const MICROS: number;
export const MAX_MARKUP_PCT: number;
export function toMicros(usd: number): number;
export function fromMicros(micros: number): number;
export function clampMarkup(pct: unknown): number;
export function priceWithMarkup(
  costUsd: number,
  markupPct: number,
): { cost_micros: number; markup_micros: number; total_micros: number; markup_pct: number };
export function stripeFeeCents(grossCents: number, fee?: { pct?: number; fixedCents?: number }): number;

export class InsufficientFundsError extends Error {
  status: 402;
  payload: {
    error: string;
    code: 'insufficient_credits';
    owner_id: string;
    balance_usd: number;
    needed_usd: number;
  };
}

export function createMemoryWalletStore(): WalletStore;
export function createFileWalletStore(options: { path: string }): Promise<WalletStore>;
export function createSupabaseWalletStore(options: {
  url: string;
  serviceKey: string;
  fetch?: typeof fetch;
}): WalletStore;

// ── Stripe Checkout top-ups ─────────────────────────────────────────────────

export function createTopupCheckout(opts: {
  secretKey: string;
  ownerId: string;
  amountUsd: number;
  markupPct?: number;
  app?: string;
  successUrl: string;
  cancelUrl: string;
  productName?: string;
  description?: string;
  minUsd?: number;
  maxUsd?: number;
  allowLive?: boolean;
  fetch?: typeof fetch;
}): Promise<{ id: string; url: string }>;

export function verifyStripeSignature(o: {
  payload: string;
  header: string | undefined;
  secret: string;
  toleranceSec?: number;
  nowSec?: number;
}): boolean;

export function handleStripeWebhook(o: {
  wallet: Wallet;
  payload: string;
  header: string | undefined;
  webhookSecret: string;
  fee?: { pct?: number; fixedCents?: number };
  nowSec?: number;
}): Promise<{ statusCode: number; body: Record<string, unknown> }>;
