alter table public.orders add column if not exists price_pending boolean not null default false;
notify pgrst, 'reload schema';
