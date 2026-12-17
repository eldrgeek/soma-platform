-- Run from packages/soma-meter as a Postgres superuser on a scratch server:
--   psql -X -f scripts/wallet-sql-check.sql
-- Creates and fills a throwaway database wallet_check; never point it at the shared project.
\set ON_ERROR_STOP 1
drop database if exists wallet_check;
create database wallet_check;
\c wallet_check
do $$ begin create role service_role; exception when duplicate_object then null; end $$;
do $$ begin create role anon; exception when duplicate_object then null; end $$;
do $$ begin create role authenticated; exception when duplicate_object then null; end $$;
\i sql/wallet.sql
\i sql/wallet.sql
select public.wallet_upsert('ana', 50, false, null) is not null as upsert_ok;
select public.wallet_apply('ana','soma-rooms','topup', 4550000, 0,0,null,'stripe:cs_1','{"gross_cents":500}'::jsonb, null)->>'status' as s1;
select public.wallet_apply('ana','soma-rooms','topup', 4550000, 0,0,null,'stripe:cs_1','{}'::jsonb, null)->>'status' as dup;
select public.wallet_apply('ana','soma-rooms','charge', -43500, 29000,14500,50,'call-1','{}'::jsonb, null)->>'balance_micros' as after_charge;
select public.wallet_apply('ana',null,'refund', -9000000, 0,0,null,'r1','{}'::jsonb, 0)->>'status' as refund_refused;
select public.wallet_apply('bob','soma-rooms','charge', -10, 10,0,0,'call-b','{}'::jsonb, null)->>'balance_micros' as new_owner_negative;
select public.wallet_markup_total() as markup_total;
select owner_id, balance_micros, markup_pct from public.wallets order by 1;
select (select sum(amount_micros) from wallet_ledger where owner_id='ana') = (select balance_micros from wallets where owner_id='ana') as ledger_matches;
