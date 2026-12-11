-- TECH HOME ERP — table de réception des commandes Shopify (webhook)
-- À coller dans Supabase → SQL Editor → Run

create table if not exists public.shopify_inbox (
  order_id     text primary key,          -- id unique de la commande Shopify
  order_number text,                       -- ex. #1001
  payload      jsonb,                       -- commande normalisée pour l'ERP
  received_at  timestamptz default now(),
  imported     boolean default false        -- true une fois reprise dans l'ERP
);

alter table public.shopify_inbox enable row level security;

-- L'ERP (clé publique) peut lire les commandes et marquer "imported".
-- L'insertion se fait uniquement par la fonction serveur (service role), qui ignore RLS.
drop policy if exists "inbox read"   on public.shopify_inbox;
drop policy if exists "inbox update" on public.shopify_inbox;
create policy "inbox read"   on public.shopify_inbox for select using (true);
create policy "inbox update" on public.shopify_inbox for update using (true) with check (true);
