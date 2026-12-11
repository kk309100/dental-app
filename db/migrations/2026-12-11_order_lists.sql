create table if not exists public.order_lists (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);
create table if not exists public.order_list_items (
  id uuid primary key default gen_random_uuid(),
  list_id uuid not null references public.order_lists(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  sort_no int not null default 0,
  unique (list_id, product_id)
);
alter table public.order_lists enable row level security;
alter table public.order_list_items enable row level security;
drop policy if exists admin_all on public.order_lists;
create policy admin_all on public.order_lists for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists admin_all on public.order_list_items;
create policy admin_all on public.order_list_items for all to authenticated using (public.is_admin()) with check (public.is_admin());
select 'ok' as result;
