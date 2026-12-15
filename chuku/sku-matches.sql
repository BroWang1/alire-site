-- Chuku: the product match list. "This product name on a Whatnot slip is this SKU in 4Seller."
-- Run after schema.sql, keys.sql and fourseller.sql. Safe to re-run.
-- Used by the label sorter when a slip prints no SKU, or a SKU that 4Seller does not have. A slip SKU that 4Seller
-- does have always wins over this list. Only rows a signed-in user approved are ever used.

-- 1. The SKU each slip row printed, kept with the stored slip rows. null = stored before this column existed
--    (not known), '' = the slip printed no SKU.
alter table items add column if not exists sku text;

-- 2. The list itself. Server only: read and written by the chuku-4seller function.
create table if not exists sku_matches (
  name_key   text primary key,            -- the product name, simplified (nameKey in chuku-4seller)
  product    text not null,               -- the name as the slip prints it
  slip_sku   text,                        -- the SKU the slip printed when this was suggested, for the eye only
  sku        text,                        -- the SKU in 4Seller; null with status 'none'
  status     text not null default 'suggested' check (status in ('suggested', 'approved', 'none')),
                                          -- suggested: waiting for a person | approved: used | none: not in 4Seller
  note       text,                        -- why it was suggested; "check" at the start = only a guess
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  check (status <> 'approved' or sku is not null)
);
alter table sku_matches enable row level security;
revoke all on sku_matches from anon, authenticated;

-- 3. Products on recent slips with the SKU they printed, for the "to match" list. Connected shops only: the label
--    sorter is a public page and other shops' slips are not ours to match.
create or replace function sku_match_candidates(p_days int default 45)
returns table (product text, sku text, units bigint, last_date date)
language sql stable security definer set search_path = public as $$
  select i.product, i.sku, sum(i.qty), max(i.order_date)
    from items i
   where i.sku is not null and i.order_date >= current_date - p_days
     and i.product not ilike '%giveaway%'
     and lower(i.shop) in (select lower(k.shop) from shop_keys k where k.removed_at is null)
   group by i.product, i.sku
   order by (i.sku = '') desc, 3 desc      -- if the limit is ever reached, rows with no SKU are not the ones cut
   limit 1000;
$$;
revoke all on function sku_match_candidates(int) from public, anon, authenticated;
grant execute on function sku_match_candidates(int) to service_role;
