-- ============================================================================
-- @soma/meter wallet — prepaid AI credits: one balance per owner, an
-- append-only ledger, and service-role RPCs that change both atomically.
--
-- NOT APPLIED anywhere yet. Taking money waits on Mike's yes (Tier C);
-- applying this schema to the shared project (omfwcodoimjmbrhssvfl) comes with it.
-- Checked on Postgres 16 with scripts/wallet-sql-check.sql (re-apply, duplicate
-- ref, refund floor, 40 parallel calls on 20 refs: ledger sum = balance).
--
-- Money is integer micro-dollars (1 USD = 1,000,000). owner_id is text so any
-- app's person id fits (SOMA Auth uuid, a Rooms member id).
-- ============================================================================

create table if not exists public.wallets (
  owner_id       text primary key,
  balance_micros bigint not null default 0,
  markup_pct     numeric(7,2) not null default 0 check (markup_pct >= 0 and markup_pct <= 1000),
  low_notice_at  timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create table if not exists public.wallet_ledger (
  id             uuid primary key default gen_random_uuid(),
  owner_id       text not null references public.wallets (owner_id),
  app            text,
  kind           text not null check (kind in ('topup', 'charge', 'refund', 'adjust')),
  amount_micros  bigint not null,
  cost_micros    bigint not null default 0,
  markup_micros  bigint not null default 0,
  markup_pct     numeric(7,2),
  ref            text not null unique,
  meta           jsonb not null default '{}'::jsonb,
  created_at     timestamptz not null default now()
);

create index if not exists wallet_ledger_owner_ts_idx
  on public.wallet_ledger (owner_id, created_at desc);

-- Servers only. No browser reads balances straight from the tables.
alter table public.wallets enable row level security;
alter table public.wallet_ledger enable row level security;

-- ── wallet_upsert: create the wallet if missing, set markup / low notice ──

create or replace function public.wallet_upsert(
  p_owner text,
  p_markup_pct numeric default null,
  p_set_low_notice boolean default false,
  p_low_notice_at timestamptz default null
)
returns public.wallets
language plpgsql
security definer
set search_path = public
as $$
declare
  v public.wallets;
begin
  insert into public.wallets (owner_id) values (p_owner)
  on conflict (owner_id) do nothing;

  update public.wallets
     set markup_pct    = coalesce(p_markup_pct, markup_pct),
         low_notice_at = case when p_set_low_notice then p_low_notice_at else low_notice_at end,
         updated_at    = now()
   where owner_id = p_owner
  returning * into v;
  return v;
end;
$$;

-- ── wallet_apply: one ledger entry + balance change, atomic and idempotent ──
-- Returns {status: applied|duplicate|insufficient, balance_micros, entry}.
-- p_floor_micros null = no floor (charges after the spend); 0 = never below zero.

create or replace function public.wallet_apply(
  p_owner text,
  p_app text,
  p_kind text,
  p_amount_micros bigint,
  p_cost_micros bigint,
  p_markup_micros bigint,
  p_markup_pct numeric,
  p_ref text,
  p_meta jsonb,
  p_floor_micros bigint default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_balance bigint;
  v_entry   public.wallet_ledger;
begin
  insert into public.wallets (owner_id) values (p_owner)
  on conflict (owner_id) do nothing;

  -- Lock the wallet row: concurrent charges for one owner queue here.
  select balance_micros into v_balance
    from public.wallets where owner_id = p_owner for update;

  select * into v_entry from public.wallet_ledger where ref = p_ref;
  if found then
    return jsonb_build_object('status', 'duplicate',
                              'balance_micros', v_balance,
                              'entry', to_jsonb(v_entry));
  end if;

  if p_floor_micros is not null and p_amount_micros < 0
     and v_balance + p_amount_micros < p_floor_micros then
    return jsonb_build_object('status', 'insufficient',
                              'balance_micros', v_balance,
                              'entry', null);
  end if;

  insert into public.wallet_ledger
    (owner_id, app, kind, amount_micros, cost_micros, markup_micros, markup_pct, ref, meta)
  values
    (p_owner, p_app, p_kind, p_amount_micros, coalesce(p_cost_micros, 0),
     coalesce(p_markup_micros, 0), p_markup_pct, p_ref, coalesce(p_meta, '{}'::jsonb))
  returning * into v_entry;

  update public.wallets
     set balance_micros = balance_micros + p_amount_micros,
         updated_at = now()
   where owner_id = p_owner
  returning balance_micros into v_balance;

  return jsonb_build_object('status', 'applied',
                            'balance_micros', v_balance,
                            'entry', to_jsonb(v_entry));
end;
$$;

-- ── wallet_markup_total: the public "markups have funded" number ──

create or replace function public.wallet_markup_total()
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(markup_micros), 0)::bigint
    from public.wallet_ledger where kind = 'charge';
$$;

revoke all on function public.wallet_upsert(text, numeric, boolean, timestamptz) from public, anon, authenticated;
revoke all on function public.wallet_apply(text, text, text, bigint, bigint, bigint, numeric, text, jsonb, bigint) from public, anon, authenticated;
revoke all on function public.wallet_markup_total() from public, anon, authenticated;
grant execute on function public.wallet_upsert(text, numeric, boolean, timestamptz) to service_role;
grant execute on function public.wallet_apply(text, text, text, bigint, bigint, bigint, numeric, text, jsonb, bigint) to service_role;
grant execute on function public.wallet_markup_total() to service_role;
