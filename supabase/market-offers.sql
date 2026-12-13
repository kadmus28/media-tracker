-- Media Tracker · Búsqueda ampliada (Wallapop y otras ediciones del Setanta)

create table if not exists public.market_searches (
  item_id uuid primary key references public.media_items(id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  query text,                      -- texto de búsqueda propio (si no, el título)
  enabled boolean not null default true,
  last_search_at timestamptz,
  last_error text
);

create table if not exists public.market_offers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  item_id uuid not null references public.media_items(id) on delete cascade,
  source text not null,            -- Wallapop | El Setanta Nou
  external_id text not null,
  title text,
  price numeric(10,2),
  url text not null,
  image text,
  location text,
  active boolean not null default true,
  hidden boolean not null default false,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  alert_seen boolean not null default true,
  alert_at timestamptz,
  alert_old_price numeric(10,2),
  unique (item_id, source, external_id)
);
create index if not exists market_offers_user_idx on public.market_offers(user_id);

alter table public.market_searches enable row level security;
alter table public.market_offers enable row level security;

drop policy if exists "market_searches propias" on public.market_searches;
create policy "market_searches propias" on public.market_searches
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists "market_offers propias" on public.market_offers;
create policy "market_offers propias" on public.market_offers
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
