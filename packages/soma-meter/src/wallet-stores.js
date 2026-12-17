import { randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * Wallet stores. All three keep the same contract (see WalletStore in wallet.js):
 * - applyEntry is atomic per store, idempotent on `ref`, and refuses a debit that
 *   would cross `floorMicros` (null = no floor).
 *
 * @typedef {import('./wallet.js').WalletStore} WalletStore
 * @typedef {import('./wallet.js').WalletRow} WalletRow
 * @typedef {import('./wallet.js').LedgerEntry} LedgerEntry
 */

/**
 * State shape shared by the memory and file stores.
 * @typedef {{ wallets: Record<string, WalletRow>; entries: LedgerEntry[] }} WalletState
 */

/**
 * @param {WalletState} state
 * @param {() => Promise<void>} [persist]
 * @returns {WalletStore & { _state: WalletState }}
 */
function stateStore(state, persist = async () => {}) {
  /** @type {Promise<unknown>} */
  let chain = Promise.resolve();
  /**
   * Serialize every write so two charges never read the same balance.
   * @template T
   * @param {() => Promise<T> | T} fn
   * @returns {Promise<T>}
   */
  function serial(fn) {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  }

  /** @param {string} ownerId */
  function ensure(ownerId) {
    if (!state.wallets[ownerId]) {
      state.wallets[ownerId] = {
        owner_id: ownerId,
        balance_micros: 0,
        markup_pct: 0,
        low_notice_at: null,
      };
    }
    return state.wallets[ownerId];
  }

  return {
    _state: state,
    async getWallet(ownerId) {
      await chain;
      const w = state.wallets[ownerId];
      return w ? { ...w } : null;
    },
    upsertWallet(ownerId, patch) {
      return serial(async () => {
        const w = ensure(ownerId);
        if ('markup_pct' in patch && patch.markup_pct !== undefined) w.markup_pct = patch.markup_pct;
        if ('low_notice_at' in patch) w.low_notice_at = patch.low_notice_at ?? null;
        await persist();
        return { ...w };
      });
    },
    applyEntry(entry, { floorMicros }) {
      return serial(async () => {
        const dup = state.entries.find((e) => e.ref === entry.ref);
        if (dup) {
          return {
            status: /** @type {const} */ ('duplicate'),
            balance_micros: state.wallets[entry.owner_id]?.balance_micros ?? 0,
            entry: dup,
          };
        }
        const w = ensure(entry.owner_id);
        const after = w.balance_micros + entry.amount_micros;
        if (floorMicros !== null && entry.amount_micros < 0 && after < floorMicros) {
          return { status: /** @type {const} */ ('insufficient'), balance_micros: w.balance_micros, entry: null };
        }
        const row = { ...entry, id: randomUUID(), created_at: new Date().toISOString() };
        state.entries.push(row);
        w.balance_micros = after;
        await persist();
        return { status: /** @type {const} */ ('applied'), balance_micros: after, entry: row };
      });
    },
    async listEntries(ownerId, opts = {}) {
      await chain;
      const rows = state.entries.filter((e) => e.owner_id === ownerId);
      const limit = opts.limit ?? 50;
      return rows.slice(-limit).reverse();
    },
    async markupTotalMicros() {
      await chain;
      return state.entries.reduce((sum, e) => sum + (e.kind === 'charge' ? e.markup_micros : 0), 0);
    },
  };
}

/** In-memory store, for tests and one-process demos. */
export function createMemoryWalletStore() {
  return stateStore({ wallets: {}, entries: [] });
}

/**
 * One JSON file on disk: the local wallet Rooms can run before the shared tables
 * exist. Same shape as the Supabase tables, so moving is a copy of rows.
 * Single process only (writes are serialized in-process, then atomically renamed).
 *
 * @param {{ path: string }} options
 */
export async function createFileWalletStore({ path }) {
  if (!path) throw new Error('createFileWalletStore: path is required');
  /** @type {WalletState} */
  let state = { wallets: {}, entries: [] };
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    state = { wallets: parsed.wallets ?? {}, entries: parsed.entries ?? [] };
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err;
  }
  await mkdir(dirname(path), { recursive: true });
  const persist = async () => {
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 1));
    await rename(tmp, path);
  };
  return stateStore(state, persist);
}

/**
 * Supabase (PostgREST) store over the tables and RPCs in sql/wallet.sql.
 * Service-role key only: wallets are written by servers, never by browsers.
 *
 * @param {{ url: string; serviceKey: string; fetch?: typeof fetch }} options
 * @returns {WalletStore}
 */
export function createSupabaseWalletStore({ url, serviceKey, fetch: fetchImpl = globalThis.fetch }) {
  if (!url || !serviceKey) throw new Error('createSupabaseWalletStore: url and serviceKey are required');
  const base = url.replace(/\/$/, '');

  /**
   * @param {string} path
   * @param {RequestInit} [init]
   */
  async function call(path, init) {
    const resp = await fetchImpl(`${base}${path}`, {
      ...init,
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
        ...(/** @type {Record<string, string>} */ (init?.headers ?? {})),
      },
    });
    if (!resp.ok) {
      const detail = await resp.text();
      throw new Error(`wallet: ${path} → ${resp.status}: ${detail.slice(0, 300)}`);
    }
    const text = await resp.text();
    return text ? JSON.parse(text) : null;
  }

  /** @param {Record<string, unknown>} r */
  const walletRow = (r) => ({
    owner_id: String(r.owner_id),
    balance_micros: Number(r.balance_micros),
    markup_pct: Number(r.markup_pct),
    low_notice_at: /** @type {string | null} */ (r.low_notice_at ?? null),
  });

  /** @param {Record<string, unknown>} r */
  const entryRow = (r) => ({
    ...r,
    amount_micros: Number(r.amount_micros),
    cost_micros: Number(r.cost_micros),
    markup_micros: Number(r.markup_micros),
    markup_pct: r.markup_pct === null ? null : Number(r.markup_pct),
  });

  return {
    async getWallet(ownerId) {
      const rows = await call(
        `/rest/v1/wallets?owner_id=eq.${encodeURIComponent(ownerId)}&select=owner_id,balance_micros,markup_pct,low_notice_at`,
      );
      return rows?.length ? walletRow(rows[0]) : null;
    },
    async upsertWallet(ownerId, patch) {
      const row = await call(`/rest/v1/rpc/wallet_upsert`, {
        method: 'POST',
        body: JSON.stringify({
          p_owner: ownerId,
          p_markup_pct: patch.markup_pct ?? null,
          p_set_low_notice: 'low_notice_at' in patch,
          p_low_notice_at: patch.low_notice_at ?? null,
        }),
      });
      return walletRow(Array.isArray(row) ? row[0] : row);
    },
    async applyEntry(entry, { floorMicros }) {
      const res = await call(`/rest/v1/rpc/wallet_apply`, {
        method: 'POST',
        body: JSON.stringify({
          p_owner: entry.owner_id,
          p_app: entry.app,
          p_kind: entry.kind,
          p_amount_micros: entry.amount_micros,
          p_cost_micros: entry.cost_micros,
          p_markup_micros: entry.markup_micros,
          p_markup_pct: entry.markup_pct,
          p_ref: entry.ref,
          p_meta: entry.meta,
          p_floor_micros: floorMicros,
        }),
      });
      return {
        status: res.status,
        balance_micros: Number(res.balance_micros),
        entry: res.entry ? /** @type {LedgerEntry} */ (entryRow(res.entry)) : null,
      };
    },
    async listEntries(ownerId, opts = {}) {
      const rows = await call(
        `/rest/v1/wallet_ledger?owner_id=eq.${encodeURIComponent(ownerId)}&order=created_at.desc&limit=${opts.limit ?? 50}`,
      );
      return (rows ?? []).map(entryRow);
    },
    async markupTotalMicros() {
      const res = await call(`/rest/v1/rpc/wallet_markup_total`, { method: 'POST', body: '{}' });
      return Number(res ?? 0);
    },
  };
}
