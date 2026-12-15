-- Chuku: the 4Seller connection (inventory and bin locations, read only). Safe to re-run.
-- One row says whether Chuku is connected. The sign-in itself (client secret, refresh token, access token)
-- lives ONLY in Supabase Vault. Nothing here is readable from a browser: no policies, server only.

create table if not exists fourseller_conn (
  id                int primary key default 1 check (id = 1),   -- one connection for the whole site
  client_id         text,                    -- this site's app id at 4Seller (not a secret)
  status            text not null default 'not_connected',      -- not_connected | connected | needs_signin
  access_expires_at timestamptz,
  refreshing_until  timestamptz,             -- one refresh at a time
  connected_by      text,
  connected_at      timestamptz,
  last_ok_at        timestamptz,
  last_error        text
);
insert into fourseller_conn (id) values (1) on conflict (id) do nothing;

-- A sign-in that was started and is not finished yet. Removed when used, or after 15 minutes.
create table if not exists fourseller_flows (
  state      text primary key,
  verifier   text not null,
  email      text not null,
  created_at timestamptz not null default now()
);

alter table fourseller_conn  enable row level security;
alter table fourseller_flows enable row level security;
revoke all on fourseller_conn, fourseller_flows from anon, authenticated;

-- Vault wrappers, server (service_role) only.
create or replace function fourseller_secret_set(p_name text, p_value text)
returns void language plpgsql security definer set search_path = public, vault as $$
declare sid uuid;
begin
  if p_name not in ('client_secret', 'refresh_token', 'access_token') then raise exception 'unknown secret name'; end if;
  select id into sid from vault.secrets where name = 'fourseller_' || p_name;
  if sid is null then
    perform vault.create_secret(p_value, 'fourseller_' || p_name, '4Seller connection: ' || p_name);
  else
    perform vault.update_secret(sid, p_value);
  end if;
end $$;

create or replace function fourseller_secret_get(p_name text)
returns text language sql security definer set search_path = public, vault as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'fourseller_' || p_name;
$$;

create or replace function fourseller_secret_drop(p_name text)
returns void language sql security definer set search_path = public, vault as $$
  delete from vault.secrets where name = 'fourseller_' || p_name;
$$;

-- This site's app at 4Seller: id and secret saved together. If one is already stored it is kept and returned.
create or replace function fourseller_client_set(p_id text, p_secret text)
returns text language plpgsql security definer set search_path = public, vault as $$
declare cur text;
begin
  select client_id into cur from fourseller_conn where id = 1 for update;
  if cur is not null then return cur; end if;
  if p_secret is null then perform fourseller_secret_drop('client_secret');
  else perform fourseller_secret_set('client_secret', p_secret); end if;
  update fourseller_conn set client_id = p_id where id = 1;
  return p_id;
end $$;

create or replace function fourseller_client_reset()
returns void language plpgsql security definer set search_path = public, vault as $$
begin
  update fourseller_conn set client_id = null where id = 1;
  delete from vault.secrets where name = 'fourseller_client_secret';
end $$;

-- Take the right to refresh the sign-in (true for one caller at a time, for 20 seconds).
create or replace function fourseller_claim_refresh()
returns boolean language plpgsql security definer set search_path = public as $$
begin
  update fourseller_conn set refreshing_until = now() + interval '20 seconds'
    where id = 1 and (refreshing_until is null or refreshing_until < now());
  return found;
end $$;

revoke all on function fourseller_secret_set(text, text) from public, anon, authenticated;
revoke all on function fourseller_secret_get(text)       from public, anon, authenticated;
revoke all on function fourseller_secret_drop(text)      from public, anon, authenticated;
revoke all on function fourseller_claim_refresh()        from public, anon, authenticated;
revoke all on function fourseller_client_set(text, text) from public, anon, authenticated;
revoke all on function fourseller_client_reset()         from public, anon, authenticated;
grant execute on function fourseller_secret_set(text, text) to service_role;
grant execute on function fourseller_secret_get(text)       to service_role;
grant execute on function fourseller_secret_drop(text)      to service_role;
grant execute on function fourseller_claim_refresh()        to service_role;
grant execute on function fourseller_client_set(text, text) to service_role;
grant execute on function fourseller_client_reset()         to service_role;

-- ---------- the bin list for the public label sorter ----------
-- A copy of "which SKU is in which bin" and the address of its photo (nothing else: no names, stock or cost). The public label sorter is
-- answered from this copy, so however often that page is asked, 4Seller is read at most once every 2 minutes.
create table if not exists fourseller_bins (
  id            int primary key default 1 check (id = 1),
  rows          jsonb not null default '[]',     -- [{ "sku": "TOY-NV-0137", "bins": ["B-1-02"], "image": "https://..." }]
  total         int,
  pulled_at     timestamptz,
  pulling_until timestamptz,                     -- one pull at a time
  last_error    text
);
insert into fourseller_bins (id) values (1) on conflict (id) do nothing;
alter table fourseller_bins enable row level security;
revoke all on fourseller_bins from anon, authenticated;

create or replace function fourseller_claim_pull()
returns boolean language plpgsql security definer set search_path = public as $$
begin
  update fourseller_bins set pulling_until = now() + interval '2 minutes'
    where id = 1 and (pulling_until is null or pulling_until < now());
  return found;
end $$;
revoke all on function fourseller_claim_pull() from public, anon, authenticated;
grant execute on function fourseller_claim_pull() to service_role;
