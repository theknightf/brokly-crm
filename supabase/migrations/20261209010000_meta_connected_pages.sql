-- Per-agent Facebook / Instagram connections.
-- Every agent connects their OWN Pages / Instagram Business accounts; leads from a connected page go to that agent.
-- Page access tokens are stored in Supabase Vault (encrypted at rest); the tables only hold the vault secret id.
-- The CRM is single-company, so there is no company_id column.
--
-- All writes go through the server (service role). Agents may only READ their own rows, admins read all.

-- ── Vault helpers (service role only) ───────────────────────────────────────────────────────────────────────
create or replace function public.meta_store_secret(p_secret text, p_name text, p_description text default '')
returns uuid
language plpgsql
security definer
set search_path to 'public', 'vault'
as $$
begin
  return vault.create_secret(p_secret, p_name, p_description);
end;
$$;

create or replace function public.meta_read_secret(p_id uuid)
returns text
language sql
security definer
stable
set search_path to 'public', 'vault'
as $$
  select decrypted_secret from vault.decrypted_secrets where id = p_id
$$;

create or replace function public.meta_delete_secret(p_id uuid)
returns void
language sql
security definer
set search_path to 'public', 'vault'
as $$
  delete from vault.secrets where id = p_id
$$;

revoke all on function public.meta_store_secret(text, text, text) from public, anon, authenticated;
revoke all on function public.meta_read_secret(uuid) from public, anon, authenticated;
revoke all on function public.meta_delete_secret(uuid) from public, anon, authenticated;
grant execute on function public.meta_store_secret(text, text, text) to service_role;
grant execute on function public.meta_read_secret(uuid) to service_role;
grant execute on function public.meta_delete_secret(uuid) to service_role;

-- ── connected_pages ─────────────────────────────────────────────────────────────────────────────────────────
create table if not exists public.connected_pages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.user_profiles (id) on delete cascade,   -- the agent who owns the connection
  platform text not null check (platform in ('facebook', 'instagram')),
  external_id text not null unique,                    -- Facebook page id, or Instagram business account id
  page_id text not null,                               -- the Facebook page behind it (an Instagram account is reached through its page)
  page_name text not null default '',
  token_secret_id uuid,                                -- vault.secrets id of the page access token (null once disconnected)
  subscribed_fields text[] not null default '{}',
  status text not null default 'active' check (status in ('active', 'token_expired', 'disconnected')),
  last_error text,
  connected_at timestamptz not null default now(),
  last_event_at timestamptz,
  updated_at timestamptz not null default now()
);
create index if not exists idx_connected_pages_user on public.connected_pages (user_id);
create index if not exists idx_connected_pages_page on public.connected_pages (page_id);

alter table public.connected_pages enable row level security;
drop policy if exists connected_pages_select on public.connected_pages;
create policy connected_pages_select on public.connected_pages
  for select to authenticated
  using (user_id = auth.uid() or public.is_admin_or_owner_v2());

-- No insert/update/delete policies: the server (service role) is the only writer. The token reference is not readable.
revoke all on public.connected_pages from anon, authenticated;
grant select (id, user_id, platform, external_id, page_id, page_name, subscribed_fields, status, last_error, connected_at, last_event_at, updated_at)
  on public.connected_pages to authenticated;

-- ── short-lived OAuth sessions (the agent's long-lived user token, in the vault, until they pick their pages) ──
create table if not exists public.meta_connect_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.user_profiles (id) on delete cascade,
  token_secret_id uuid not null,
  expires_at timestamptz not null default now() + interval '15 minutes',
  created_at timestamptz not null default now()
);
alter table public.meta_connect_sessions enable row level security;
revoke all on public.meta_connect_sessions from anon, authenticated;

-- ── leads created from a page (idempotency by Meta leadgen id, and the per-page lead count) ─────────────────
create table if not exists public.meta_lead_events (
  id uuid primary key default gen_random_uuid(),
  connected_page_id uuid references public.connected_pages (id) on delete set null,
  lead_id uuid,
  leadgen_id text not null unique,
  outcome text not null default 'created' check (outcome in ('created', 'duplicate', 'error')),
  created_at timestamptz not null default now()
);
create index if not exists idx_meta_lead_events_page on public.meta_lead_events (connected_page_id);
alter table public.meta_lead_events enable row level security;
drop policy if exists meta_lead_events_select on public.meta_lead_events;
create policy meta_lead_events_select on public.meta_lead_events
  for select to authenticated
  using (
    public.is_admin_or_owner_v2()
    or exists (select 1 from public.connected_pages p where p.id = connected_page_id and p.user_id = auth.uid())
  );
revoke all on public.meta_lead_events from anon, authenticated;
grant select on public.meta_lead_events to authenticated;

-- ── webhook log (events from pages that are not connected are logged here and ignored) ───────────────────────
create table if not exists public.meta_webhook_log (
  id uuid primary key default gen_random_uuid(),
  received_at timestamptz not null default now(),
  object text,
  external_id text,
  event text,
  outcome text not null check (outcome in ('processed', 'unknown_page', 'ignored', 'error')),
  detail text
);
create index if not exists idx_meta_webhook_log_received on public.meta_webhook_log (received_at desc);
alter table public.meta_webhook_log enable row level security;
drop policy if exists meta_webhook_log_select on public.meta_webhook_log;
create policy meta_webhook_log_select on public.meta_webhook_log
  for select to authenticated using (public.is_admin_or_owner_v2());
revoke all on public.meta_webhook_log from anon, authenticated;
grant select on public.meta_webhook_log to authenticated;
