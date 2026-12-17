-- Chuku: "Inbound Log" messages. A product added with the Lark form is posted in the inventory chat of every shop ticked
-- on it, and afterwards its SKU on Whatnot is checked. Safe to re-run. Run after whatnot.sql and sku-alerts.sql.
-- The chuku-lark function does the work. Each chat's bot link lives ONLY in Supabase Vault: whoever has it can post there.

-- One row per shop. Shops are added on the Keys page; a Whatnot key is only needed for the SKU check.
create table if not exists inbound_chats (
  shop         text primary key check (shop ~ '^[a-z0-9]{2,60}$'),   -- the name without spaces, in small letters
  name         text not null,                        -- as the choice is called in the Lark form
  wn_shop      text references shops(shop),          -- whose listings are checked; null = the shop with the same name
  hook_hint    text,                                 -- last 4 characters of the link; null = no chat connected
  auto_on      boolean not null default false,
  on_since     timestamptz,                          -- only products added to Lark after this go out by themselves
  people       jsonb not null default '[]',          -- [{ "name", "hours", "id": "ou_..." or null }], tagged in every message
  ping_all     boolean not null default false,       -- "@all" in every message: reaches everyone in the chat, needs no ids
  connected_by text,
  connected_at timestamptz,
  next_try_at  timestamptz,                          -- after Lark refused a message: not before this
  last_sent_at timestamptz,
  last_error   text,
  photo_error  text,                                 -- why the last photo went out as a link
  tag_error    text,                                 -- why the last message went out without its tags
  created_at   timestamptz not null default now()
);

alter table inbound_chats add column if not exists ping_all boolean not null default false, add column if not exists tag_error text;

-- One row per shop and product (row in Lark). The unique key is what stops a second message.
create table if not exists inbound_posts (
  id         bigint generated always as identity primary key,
  shop       text not null references inbound_chats(shop) on delete cascade,
  record_id  text not null,
  sku        text not null default '',
  title      text not null default '',
  status     text not null default 'sending' check (status in ('sending', 'sent', 'unsure')),
                                                     -- sending, unsure: Lark did not answer, it may be in the chat
  sent_by    text not null,                          -- an email, or 'auto'
  sent_at    timestamptz not null default now(),
  listing    text not null default 'waiting' check (listing in ('waiting', 'ok', 'no_sku', 'wrong', 'not_found', 'stopped')),
                                                     -- what Whatnot shows; stopped: the shop was taken off it in Lark
  seen_sku   text,                                   -- the SKU on that listing when it is another one
  url        text,
  told       text[] not null default '{}',           -- which of these the chat was already told, each once
  unique (shop, record_id)
);

create table if not exists inbound_state (
  id            int primary key default 1 check (id = 1),
  running_until timestamptz,
  last_run_at   timestamptz,
  last_error    text
);
insert into inbound_state (id) values (1) on conflict (id) do nothing;

alter table inbound_chats enable row level security;
alter table inbound_posts enable row level security;
alter table inbound_state enable row level security;
revoke all on inbound_chats, inbound_posts, inbound_state from anon, authenticated;

create or replace function inbound_claim()
returns boolean language plpgsql security definer set search_path = public as $$
begin
  update inbound_state set running_until = now() + interval '3 minutes' where id = 1 and (running_until is null or running_until < now());
  return found;
end $$;

-- The link of one shop's chat. null takes it away and switches the shop off.
create or replace function inbound_hook_set(p_shop text, p_url text, p_email text)
returns void language plpgsql security definer set search_path = public, vault as $$
declare sid uuid; n text := 'lark_inbound_hook_' || p_shop;
begin
  if not exists (select 1 from inbound_chats where shop = p_shop) then raise exception 'no such shop'; end if;
  select id into sid from vault.secrets where name = n;
  if p_url is null then delete from vault.secrets where name = n;
  elsif sid is null then perform vault.create_secret(p_url, n, 'Lark group bot for new products');
  else perform vault.update_secret(sid, p_url); end if;
  update inbound_chats set hook_hint = right(p_url, 4), connected_by = case when p_url is null then null else p_email end,
    connected_at = case when p_url is null then null else now() end, auto_on = auto_on and p_url is not null,
    next_try_at = null, last_error = null where shop = p_shop;
end $$;
create or replace function inbound_hook_get(p_shop text)
returns text language sql security definer set search_path = public, vault as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'lark_inbound_hook_' || p_shop;
$$;
revoke all on function inbound_claim()                      from public, anon, authenticated;
revoke all on function inbound_hook_set(text, text, text)   from public, anon, authenticated;
revoke all on function inbound_hook_get(text)               from public, anon, authenticated;
grant execute on function inbound_claim()                    to service_role;
grant execute on function inbound_hook_set(text, text, text) to service_role;
grant execute on function inbound_hook_get(text)             to service_role;

-- Every 5 minutes, and only while a shop is switched on.
select cron.unschedule('chuku-inbound') where exists (select 1 from cron.job where jobname = 'chuku-inbound');
select cron.schedule(
  'chuku-inbound', '4-59/5 * * * *',
  $$ select net.http_post(
       url := 'https://cxsqqniunjenklxexbvb.supabase.co/functions/v1/chuku-lark',
       headers := jsonb_build_object('Content-Type', 'application/json',
                    'apikey', 'sb_publishable_CdZMIc0Jb6oLmnyY0AmQNw_rGAV6Ogz',
                    'Authorization', 'Bearer sb_publishable_CdZMIc0Jb6oLmnyY0AmQNw_rGAV6Ogz',
                    'x-sync-key', (select value from chuku_settings where key = 'sync_key')),
       body := '{"action":"inbound_run"}'::jsonb,
       timeout_milliseconds := 150000)
     where exists (select 1 from inbound_chats where auto_on and hook_hint is not null) $$
);
