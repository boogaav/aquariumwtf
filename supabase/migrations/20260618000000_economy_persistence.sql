-- $FISH economy persistence: survive server restarts/redeploys.
-- The game server writes with the SERVICE ROLE key (bypasses RLS). RLS is
-- enabled with NO policies, so anon/authenticated clients can neither read nor
-- write these tables — only the service role (server) touches them.

-- Spendable ticket balance per wallet (bought minus spent on entries).
create table if not exists public.wallet_balances (
  wallet     text primary key,
  tickets    integer not null default 0,
  updated_at timestamptz not null default now()
);

-- Redeemed on-chain ticket purchases — anti-replay across restarts.
create table if not exists public.ticket_deposits (
  signature   text primary key,
  wallet      text not null,
  tickets     integer not null,
  redeemed_at timestamptz not null default now()
);

-- Staked prize-pool counter, keyed by event window (epoch-ms start).
create table if not exists public.event_state (
  event_starts_at bigint primary key,
  tickets_staked  integer not null default 0,
  updated_at      timestamptz not null default now()
);

alter table public.wallet_balances enable row level security;
alter table public.ticket_deposits enable row level security;
alter table public.event_state     enable row level security;
-- Intentionally NO policies: deny all non-service-role access.
