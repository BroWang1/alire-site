-- Chuku: "this product printed no SKU" messages to a Lark group, and who may fill the SKUs in. Safe to re-run.
-- Run after sku-matches.sql, sync.sql and track.sql. The chuku-4seller function sends the messages and serves the page
-- /tool/chuku/skus. The Lark bot's link lives ONLY in Supabase Vault: whoever has it can post in that group.

-- 1. People who may use the Missing SKUs page and nothing else in Chuku. (allowed_users may use it too.)
create table if not exists sku_helpers (
  email    text primary key check (email = lower(email)),
  added_by text,
  added_at timestamptz not null default now()
);
alter table sku_helpers enable row level security;
revoke all on sku_helpers from anon, authenticated;

create or replace function is_sku_helper()
returns boolean language sql stable security definer set search_path = public as $$
  select is_allowed() or exists (select 1 from sku_helpers where email = lower(coalesce(auth.jwt()->>'email', '')));
$$;
revoke all on function is_sku_helper() from public;
grant execute on function is_sku_helper() to anon, authenticated;

-- 2. What was already announced: every product once, and once more if it is still missing 2 days later.
create table if not exists sku_alerts (
  name_key      text primary key,                  -- nameKey (chuku-4seller) of Whatnot's own title
  product       text not null,
  times         int not null default 1,
  first_sent_at timestamptz not null default now(),
  last_sent_at  timestamptz not null default now()
);
alter table sku_alerts enable row level security;
revoke all on sku_alerts from anon, authenticated;

-- 3. One row: is a Lark group connected, and how the last run went. hook_hint null = no group, so nothing is sent.
create table if not exists sku_alert_state (
  id            int primary key default 1 check (id = 1),
  hook_hint     text,                              -- last 4 characters of the link, for the eye only
  connected_by  text,
  connected_at  timestamptz,
  running_until timestamptz,                       -- one run at a time
  next_try_at   timestamptz,                       -- after Lark refused a message: not before this
  last_run_at   timestamptz,
  last_sent_at  timestamptz,
  last_count    int,
  unsure        int not null default 0,            -- messages in a row that Lark did not answer (they may have arrived)
  last_error    text
);
insert into sku_alert_state (id) values (1) on conflict (id) do nothing;
alter table sku_alert_state enable row level security;
revoke all on sku_alert_state from anon, authenticated;

create or replace function sku_alert_claim()
returns boolean language plpgsql security definer set search_path = public as $$
begin
  update sku_alert_state set running_until = now() + interval '2 minutes'
    where id = 1 and hook_hint is not null and (running_until is null or running_until < now())
      and (next_try_at is null or next_try_at <= now());
  return found;
end $$;

-- 4. The Lark link: kept in Vault, server only. null takes it away.
create or replace function sku_alert_hook_set(p_url text, p_email text)
returns void language plpgsql security definer set search_path = public, vault as $$
declare sid uuid;
begin
  select id into sid from vault.secrets where name = 'lark_sku_alert_hook';
  if p_url is null then delete from vault.secrets where name = 'lark_sku_alert_hook';
  elsif sid is null then perform vault.create_secret(p_url, 'lark_sku_alert_hook', 'Lark group bot for missing SKUs');
  else perform vault.update_secret(sid, p_url); end if;
  update sku_alert_state set hook_hint = right(p_url, 4), connected_by = case when p_url is null then null else p_email end,
    connected_at = case when p_url is null then null else now() end, running_until = null, next_try_at = null, last_error = null where id = 1;
end $$;
create or replace function sku_alert_hook_get()
returns text language sql security definer set search_path = public, vault as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'lark_sku_alert_hook';
$$;

-- 5. Products on recent slips with the SKU they printed ('' = none), like sku_match_candidates, but only slip rows whose
--    order number is a real Whatnot order of that shop (wn_shipment_cache), with Whatnot's own title for it (lot number
--    off). The label sorter is a public page: the Lark group gets the title, never the words of whoever dropped a PDF.
create or replace function sku_slip_products(p_days int default 45)
returns table (product text, sku text, title text, units bigint, last_date date)
language sql stable security definer set search_path = public as $$
  with orders as materialized (
    select distinct lower(c.shop) as shop, o->>'id' as id, o->'items' as items
      from wn_shipment_cache c cross join lateral jsonb_array_elements(c.orders) o
     where exists (select 1 from shop_keys k where lower(k.shop) = lower(c.shop) and k.removed_at is null))
  select i.product, i.sku, (array_agg(t.title order by t.fit, t.title))[1], sum(i.qty), max(i.order_date)
    from items i join orders r on r.shop = lower(i.shop) and r.id = i.order_number
    -- Whatnot's name for the slip's product. An order can hold several: the same name first, then one that begins like
    -- the other, then one with the same first letters.
    cross join lateral (
      select w.title, case when w.k = p.k then 0 when starts_with(w.k, p.k) or starts_with(p.k, w.k) then 1 when left(w.k, 8) = left(p.k, 8) then 2 else 3 end as fit
        from (select lower(regexp_replace(i.product, '[^[:alnum:]]', '', 'g')) as k) p
       cross join lateral (
         select n.title, lower(regexp_replace(n.title, '[^[:alnum:]]', '', 'g')) as k
           from jsonb_array_elements(r.items) x
          cross join lateral (select regexp_replace(x->>'title', '\s+#\d+(\s*\[[^\]]*\])?\s*$', '') as title) n
          where coalesce(x->>'title', '') <> '') w
       order by 2, 1 limit 1) t
   where i.sku is not null and i.order_date >= current_date - p_days
     and i.product not ilike '%giveaway%'
   group by i.product, i.sku
   order by (i.sku = '') desc, 4 desc
   limit 1000;
$$;

revoke all on function sku_alert_claim()                 from public, anon, authenticated;
revoke all on function sku_alert_hook_set(text, text)    from public, anon, authenticated;
revoke all on function sku_alert_hook_get()              from public, anon, authenticated;
revoke all on function sku_slip_products(int)            from public, anon, authenticated;
grant execute on function sku_alert_claim()              to service_role;
grant execute on function sku_alert_hook_set(text, text) to service_role;
grant execute on function sku_alert_hook_get()           to service_role;
grant execute on function sku_slip_products(int)         to service_role;

-- 6. Every 5 minutes, and only while a group is connected: look for products not announced yet.
select cron.unschedule('chuku-sku-alert') where exists (select 1 from cron.job where jobname = 'chuku-sku-alert');
select cron.schedule(
  'chuku-sku-alert', '2-59/5 * * * *',
  $$ select net.http_post(
       url := 'https://cxsqqniunjenklxexbvb.supabase.co/functions/v1/chuku-4seller',
       headers := jsonb_build_object('Content-Type', 'application/json',
                    'apikey', 'sb_publishable_CdZMIc0Jb6oLmnyY0AmQNw_rGAV6Ogz',
                    'Authorization', 'Bearer sb_publishable_CdZMIc0Jb6oLmnyY0AmQNw_rGAV6Ogz',
                    'x-sync-key', (select value from chuku_settings where key = 'sync_key')),
       body := '{"action":"sku_alert_run"}'::jsonb,
       timeout_milliseconds := 60000)
     where exists (select 1 from sku_alert_state where hook_hint is not null) $$
);
