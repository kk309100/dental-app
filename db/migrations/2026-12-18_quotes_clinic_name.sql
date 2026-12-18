alter table public.quotes add column if not exists clinic_name text;

select column_name, data_type from information_schema.columns where table_schema = 'public' and table_name = 'quotes' and column_name = 'clinic_name';
