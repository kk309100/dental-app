create or replace function public.my_clinic_id() returns uuid
language sql security definer stable set search_path = public as $$
  select clinic_id from public.profiles where id = auth.uid()
$$;
grant execute on function public.my_clinic_id() to authenticated;

create table if not exists public.clinic_order_templates (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics(id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now()
);
create table if not exists public.clinic_order_template_items (
  id uuid primary key default gen_random_uuid(),
  template_id uuid not null references public.clinic_order_templates(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  quantity integer not null default 1,
  sort_no integer not null default 0,
  unique (template_id, product_id)
);
create index if not exists idx_clinic_order_templates_clinic on public.clinic_order_templates(clinic_id);
create index if not exists idx_clinic_order_template_items_tpl on public.clinic_order_template_items(template_id);

alter table public.clinic_order_templates enable row level security;
alter table public.clinic_order_template_items enable row level security;

drop policy if exists admin_all on public.clinic_order_templates;
create policy admin_all on public.clinic_order_templates for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists clinic_own on public.clinic_order_templates;
create policy clinic_own on public.clinic_order_templates for all to authenticated using (clinic_id = public.my_clinic_id()) with check (clinic_id = public.my_clinic_id());

drop policy if exists admin_all on public.clinic_order_template_items;
create policy admin_all on public.clinic_order_template_items for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists clinic_own on public.clinic_order_template_items;
create policy clinic_own on public.clinic_order_template_items for all to authenticated
  using (exists (select 1 from public.clinic_order_templates t where t.id = template_id and t.clinic_id = public.my_clinic_id()))
  with check (exists (select 1 from public.clinic_order_templates t where t.id = template_id and t.clinic_id = public.my_clinic_id()));

select 'ok' as result;
