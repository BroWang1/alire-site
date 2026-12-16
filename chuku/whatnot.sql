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
  variants_at timestamptz,                           -- when the variants were read
  seen_at     timestamptz not null default now(),    -- the last walk that still had this listing
  primary key (shop, product_id)
);
create index if not exists wn_products_todo on wn_products (shop, created_at desc) where variants is null;

-- One row per shop: one walk at a time, and how the last one went.
create table if not exists wn_catalog_state (
  shop          text primary key references shops(shop),
  running_until timestamptz,
  started_at    timestamptz,
  finished_at   timestamptz,
  result        jsonb
);

alter table wn_products      enable row level security;
alter table wn_catalog_state enable row level security;
revoke all on wn_products, wn_catalog_state from anon, authenticated;
grant select on wn_products, wn_catalog_state to authenticated;
drop policy if exists "allowed read wn_products"      on wn_products;
drop policy if exists "allowed read wn_catalog_state" on wn_catalog_state;
create policy "allowed read wn_products"      on wn_products      for select to authenticated using (is_allowed());
create policy "allowed read wn_catalog_state" on wn_catalog_state for select to authenticated using (is_allowed());
