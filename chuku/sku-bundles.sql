-- Chuku: the bundle list. "This bundle SKU is made of these items." Run after sku-matches.sql. Safe to re-run.
-- 4Seller keeps bundles on its website, but its connection leaves them out, so they are written down here by hand
-- (Keys page, Bundles). Bins are never kept here: a bundle's bins are its items' bins, read live from 4Seller.

-- Server only: read and written by the chuku-4seller function.
create table if not exists sku_bundles (
  sku_key    text primary key,            -- the bundle SKU, capitals and digits only (skuKey in chuku-4seller)
  sku        text not null,               -- the bundle SKU as 4Seller writes it
  product    text not null default '',    -- its name in 4Seller, for the eye only
  parts      jsonb not null check (jsonb_typeof(parts) = 'array' and jsonb_array_length(parts) > 0),
                                          -- [{ "sku": "TOY-BK-0141-A", "qty": 1 }, ...] SKUs of normal 4Seller products
  saved_by   text,
  saved_at   timestamptz not null default now()
);
alter table sku_bundles enable row level security;
revoke all on sku_bundles from anon, authenticated;

-- The four bundles on 4Seller's Bundle tab on 2026-12-15 (from the owner's screenshot). Only into an empty list, so a
-- re-run does not bring back a bundle someone took off.
insert into sku_bundles (sku_key, sku, product, parts, saved_by)
select k, s, n, p::jsonb, b from (values
  ('TOYPL0185', 'TOY-PL-0185', '(3pcs) Dr. Seuss Mallows Mini Plush (Assorted Designs)*N', '[{"sku":"TOY-PL-0145","qty":3}]', '4Seller Bundle tab'),
  ('TOYVH0184', 'TOY-VH-0184', '(3pcs) Snow Flying Double Wing Aircraft Instruction', '[{"sku":"TOY-VH-0134","qty":3}]', '4Seller Bundle tab'),
  ('TOYBK0106', 'TOY-BK-0106', 'Z-(4PACK) Merry Christmas Micro Building Blocks Set *K', '[{"sku":"TOY-BK-0141-A","qty":1},{"sku":"TOY-BK-0142-B","qty":1},{"sku":"TOY-BK-0143-C","qty":1},{"sku":"TOY-BK-0144-D","qty":1}]', '4Seller Bundle tab'),
  ('TOYPP0183', 'TOY-PP-0183', 'Little Doctor Pretend Play Bundle (2 Medical Toy Sets)', '[{"sku":"TOY-PP-0043","qty":1},{"sku":"TOY-PP-0041","qty":1}]', '4Seller Bundle tab')
) as v (k, s, n, p, b)
where not exists (select 1 from sku_bundles);

-- The Little Doctor slips print no SKU, so that bundle is found by name. Waits for a person like every suggestion.
insert into sku_matches (name_key, product, slip_sku, sku, status, note) values
  ('littledoctorpretendplaybundle2medicaltoysets', 'Little Doctor Pretend Play Bundle (2 Medical Toy Sets)', '', 'TOY-PP-0183', 'suggested', 'same name as the bundle in 4Seller')
on conflict (name_key) do nothing;
