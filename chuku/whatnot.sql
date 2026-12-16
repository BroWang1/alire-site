-- Chuku: our own copy of each shop's listings on Whatnot, kept by the chuku-whatnot Edge Function, and the log of SKUs
-- it changed there. One set of tables for every shop on the Keys page. Safe to re-run.

create table if not exists wn_products (
  shop        text not null references shops(shop),
  product_id  text not null,
  title       text not null,
  url         text,                                  -- the listing in the seller's own dashboard
  created_at  timestamptz,
  updated_at  timestamptz,
  variants    jsonb,                                 -- [{ "id", "sku", "qty", "options": "Red / L" }]; null = not read yet
  variants_at timestamptz,                           -- when the variants were read; null = read them again
  seen_at     timestamptz not null default now(),    -- the last walk that still had this listing
  primary key (shop, product_id)
);
alter table wn_products add column if not exists tried_at timestamptz;      -- the last try to read the variants, also a failed one
drop index if exists wn_products_todo;

-- One row per shop: one walk at a time, and how the last one went.
create table if not exists wn_catalog_state (
  shop          text primary key references shops(shop),
  running_until timestamptz,
  started_at    timestamptz,
  finished_at   timestamptz,
  result        jsonb
);
-- Where a walk that did not reach the end goes on, and when that walk began.
alter table wn_catalog_state add column if not exists next_cursor text;
alter table wn_catalog_state add column if not exists walk_from   timestamptz;
alter table wn_catalog_state add column if not exists whole_at    timestamptz;   -- when the last walk that reached the end began

alter table wn_products      enable row level security;
alter table wn_catalog_state enable row level security;
revoke all on wn_products, wn_catalog_state from anon, authenticated;
grant select on wn_products, wn_catalog_state to authenticated;
drop policy if exists "allowed read wn_products"      on wn_products;
drop policy if exists "allowed read wn_catalog_state" on wn_catalog_state;
create policy "allowed read wn_products"      on wn_products      for select to authenticated using (is_allowed());
create policy "allowed read wn_catalog_state" on wn_catalog_state for select to authenticated using (is_allowed());

-- Every SKU Chuku changed on Whatnot, with what was there before, so it can be put back.
create table if not exists wn_sku_changes (
  id         bigint generated always as identity primary key,
  shop       text not null references shops(shop),
  product_id text not null,
  variant_id text not null,
  title      text not null,
  old_sku    text,                                   -- null = the listing had none
  new_sku    text not null,
  status     text not null default 'sent' check (status in ('sent', 'done', 'refused', 'unsure', 'put_back')),
                                                     -- sent: nobody knows yet | done: seen on Whatnot afterwards
                                                     -- unsure: sent, but Whatnot could not be read afterwards
  http       int,
  note       text,
  changed_by text not null,
  changed_at timestamptz not null default now(),
  undone_by  text,
  undone_at  timestamptz,
  back_at    timestamptz                             -- "put it back" was sent, but nobody knows if it arrived
);
alter table wn_sku_changes enable row level security;
revoke all on wn_sku_changes from anon, authenticated;
grant select on wn_sku_changes to authenticated;
drop policy if exists "allowed read wn_sku_changes" on wn_sku_changes;
create policy "allowed read wn_sku_changes" on wn_sku_changes for select to authenticated using (is_allowed());

-- Every hour: bring the copy of the listings up to date, for every shop with a working key.
select cron.unschedule('chuku-whatnot') where exists (select 1 from cron.job where jobname = 'chuku-whatnot');
select cron.schedule(
  'chuku-whatnot', '17 * * * *',
  $$ select net.http_post(
       url := 'https://cxsqqniunjenklxexbvb.supabase.co/functions/v1/chuku-whatnot',
       headers := jsonb_build_object('Content-Type', 'application/json',
                    'apikey', 'sb_publishable_CdZMIc0Jb6oLmnyY0AmQNw_rGAV6Ogz',
                    'Authorization', 'Bearer sb_publishable_CdZMIc0Jb6oLmnyY0AmQNw_rGAV6Ogz',
                    'x-sync-key', (select value from chuku_settings where key = 'sync_key')),
       body := '{"action":"catalog"}'::jsonb,
       timeout_milliseconds := 150000) $$
);
