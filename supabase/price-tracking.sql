-- Media Tracker · Seguimiento de precios de la lista "Comprar (Físico)"
-- Ejecutar una vez en Supabase > SQL Editor. Solo añade tablas nuevas; no toca media_items.

-- 1) Enlaces de tienda que se vigilan (uno por tienda y artículo)
create table if not exists public.price_watches (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  item_id uuid not null references public.media_items(id) on delete cascade,
  shop text not null,
  url text not null,
  asin text,                       -- Amazon: para el enlace a Keepa
  ean text,                        -- código de barras, si la tienda lo da
  edition text,                    -- formato de esa tienda: Blu-ray, DVD, 4K...
  manual boolean not null default false, -- true = no se lee sola (Amazon)
  active boolean not null default true,
  target_price numeric(10,2),      -- aviso cuando el precio llegue aquí
  last_price numeric(10,2),
  previous_price numeric(10,2),
  lowest_price numeric(10,2),
  last_availability text,          -- in_stock | out_of_stock | unknown
  last_availability_text text,
  last_checked_at timestamptz,
  last_change_at timestamptz,
  last_error text,
  alert text,                      -- drop | target | back_in_stock
  alert_old_price numeric(10,2),
  alert_at timestamptz,
  alert_seen boolean not null default true,
  created_at timestamptz not null default now(),
  unique (item_id, url)
);
create index if not exists price_watches_user_idx on public.price_watches(user_id);
create index if not exists price_watches_item_idx on public.price_watches(item_id);

-- 2) Histórico de precios
create table if not exists public.price_history (
  id bigint generated always as identity primary key,
  watch_id uuid not null references public.price_watches(id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  price numeric(10,2),
  availability text,
  checked_at timestamptz not null default now()
);
create index if not exists price_history_watch_idx on public.price_history(watch_id, checked_at desc);

-- 3) Seguridad: cada usuario solo ve y cambia lo suyo
alter table public.price_watches enable row level security;
alter table public.price_history enable row level security;

drop policy if exists "price_watches propios" on public.price_watches;
create policy "price_watches propios" on public.price_watches
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists "price_history propio" on public.price_history;
create policy "price_history propio" on public.price_history
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- 4) Revisión diaria automática (8:00 hora peninsular en invierno = 07:00 UTC)
--    Antes: crea el secreto CRON_SECRET de la función (ver INSTRUCCIONES.md) y pega
--    el mismo valor abajo en lugar de PEGA_AQUI_TU_CRON_SECRET.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('media-tracker-precios')
where exists (select 1 from cron.job where jobname = 'media-tracker-precios');

select cron.schedule(
  'media-tracker-precios',
  '0 7 * * *',
  $$
  select net.http_post(
    url := 'https://akyewbyhbgcvlcblkerb.supabase.co/functions/v1/price-check',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFreWV3YnloYmdjdmxjYmxrZXJiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTAyMzczNTYsImV4cCI6MjEwNTgxMzM1Nn0.J3eunUN-qE99cgocSSNO93oNH9nZbSP-C-dJYSyPdlA',
      'x-cron-secret', 'PEGA_AQUI_TU_CRON_SECRET'
    ),
    body := '{"action":"check"}'::jsonb,
    timeout_milliseconds := 150000
  );
  $$
);
