alter table public.order_items add column if not exists sort_no integer;

create index if not exists idx_order_items_order_sort on public.order_items (order_id, sort_no);

select column_name, data_type from information_schema.columns where table_schema = 'public' and table_name = 'order_items' and column_name = 'sort_no';

create or replace function public.is_admin() returns boolean
language sql security definer stable set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin')
$$;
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
